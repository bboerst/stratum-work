"use client";

import React, { useEffect, useMemo, useState } from "react";
import * as d3 from "d3";
import type { SettingsOf, VisualProps } from "../framework/types";
import { useCoinbaseIdentity } from "../framework/data";
import { useElementWidth } from "../framework/useElementWidth";
import { VisualMessage } from "../framework/VisualFrame";
import { usePerfGate } from "@/lib/perfReady";
import { tipAttrs } from "@/lib/touchTooltip";
import { DAY_MS, type FeedIdentitySeries } from "@/lib/coinbaseIdentity";
import {
  SWITCH_BAR_COLOR,
  UNMATCHED_COLOR,
  UNPARSED_COLOR,
  bucketIndexAtX,
  bucketSwitchingFeeds,
  bucketizeConnection,
  bucketizeFeed,
  bucketsForWindowDays,
  buildLegendIdentities,
  buildStripMarks,
  filterAndSortFeeds,
  formatFeedBucketTooltip,
  formatFeedSummary,
  formatSwitchBucketTooltip,
  formatUtcFull,
  formatUtcTick,
  identityColor,
  identityLabel,
  timeAxisTicks,
  type CoinbaseIdentitySort,
  type FeedBucketCell,
} from "./selectors";
import type { coinbaseIdentitySettings } from "./settings";

type Settings = SettingsOf<typeof coinbaseIdentitySettings>;

const WINDOW_PRESETS = [7, 30, 60, 90] as const;

const TOP_PAD = 18;
const SWITCH_ROW_H = 38;
const DIVIDER_H = 14;
const FEED_ROW_H = 26;
const FEED_ROW_H_NARROW = 40;
const BAR_H = 14;
const BOTTOM_PAD = 28;
const LABEL_W = 144;
const SUM_W = 136;
const NARROW = 580;

interface HoverState {
  /** -1 for the top "feeds changing" bar; >= 0 for an index in `visibleFeeds`. */
  rowIndex: number;
  bucket: number;
  clientX: number;
  clientY: number;
}

const METHODOLOGY_NOTE =
  "Reads every collector connection's raw templates across all chains (not deduplicated to one stream per pool), " +
  "sampled hourly at each connection's first and last template. Identities match parsed coinbase tags against the " +
  "public pool list (inferred: a tag is what a pool writes in its coinbase, not proof of who built or operates it). " +
  "Unmatched tags appear in neutral slate with redacted plain text on hover; empty space is a collection gap.";

export default function CoinbaseIdentity({ settings, instanceKey }: VisualProps<typeof coinbaseIdentitySettings>) {
  const s = settings as Settings;
  const settingDays = Number(s.window) || 30;
  const sort = s.sort as CoinbaseIdentitySort;

  // Stable mount-time ceiling rounded to the minute so re-renders keep a fixed query key until user pans/zooms.
  const [liveAnchorMs, setLiveAnchorMs] = useState<number>(() => Math.floor(Date.now() / 60_000) * 60_000);
  // Local interactive window overrides (reset cleanly when the Settings panel's window/changedOnly changes).
  const [windowOverride, setWindowOverride] = useState<{ base: number; days: number } | null>(null);
  const [changedOverride, setChangedOverride] = useState<{ base: boolean; value: boolean } | null>(null);
  // Offset in ms backward from `liveAnchorMs` (0 = live edge).
  const [panOffsetMs, setPanOffsetMs] = useState(0);
  const [selectedFeed, setSelectedFeed] = useState<string | null>(null);
  const [hover, setHover] = useState<HoverState | null>(null);

  const windowDays = windowOverride?.base === settingDays ? windowOverride.days : settingDays;
  const changedOnly = changedOverride?.base === s.changedOnly ? changedOverride.value : s.changedOnly;

  const spanMs = windowDays * DAY_MS;
  const toMs = Math.max(spanMs, liveAnchorMs - panOffsetMs);
  const fromMs = toMs - spanMs;
  const buckets = bucketsForWindowDays(windowDays);
  const liveEdge = panOffsetMs === 0;

  const { data, loading, error, retry } = useCoinbaseIdentity({ from: fromMs, to: toMs, buckets, liveEdge });
  const { ref, width } = useElementWidth<HTMLDivElement>(720);

  const settled = !loading || error !== null || data !== null;
  usePerfGate("coinbase-identity", settled);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelectedFeed(null);
        setHover(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const visibleFeeds = useMemo(
    () => (data ? filterAndSortFeeds(data.feeds, changedOnly, sort) : []),
    [data, changedOnly, sort],
  );

  const cellsByFeed = useMemo(() => {
    if (!data) return new Map<string, FeedBucketCell[]>();
    const map = new Map<string, FeedBucketCell[]>();
    for (const f of visibleFeeds) {
      map.set(f.feed, bucketizeFeed(f, data.from, data.to, data.buckets));
    }
    return map;
  }, [data, visibleFeeds]);

  const marksByFeed = useMemo(() => {
    const map = new Map<string, ReturnType<typeof buildStripMarks>>();
    for (const [feed, cells] of cellsByFeed) {
      map.set(feed, buildStripMarks(cells));
    }
    return map;
  }, [cellsByFeed]);

  const switchingFeedsPerBucket = useMemo(() => (data ? bucketSwitchingFeeds(data) : []), [data]);
  const legend = useMemo(() => buildLegendIdentities(visibleFeeds), [visibleFeeds]);

  const narrow = width > 0 && width < NARROW;
  const labelW = narrow ? 0 : LABEL_W;
  const sumW = narrow ? 0 : SUM_W;
  const rowH = narrow ? FEED_ROW_H_NARROW : FEED_ROW_H;
  const innerW = Math.max(160, (width || 720) - labelW - sumW - 8);

  const switchTopY = TOP_PAD;
  const feedTopY = switchTopY + SWITCH_ROW_H + DIVIDER_H;
  const plotBottomY = feedTopY + visibleFeeds.length * rowH;
  const totalHeight = plotBottomY + BOTTOM_PAD;

  const actualFrom = data?.from ?? fromMs;
  const actualTo = data?.to ?? toMs;
  const actualBuckets = data?.buckets ?? buckets;
  const actualBucketMs = Math.max(1, (actualTo - actualFrom) / Math.max(1, actualBuckets));

  const xScale = useMemo(
    () => d3.scaleLinear().domain([actualFrom, actualTo]).range([0, innerW]),
    [actualFrom, actualTo, innerW],
  );

  const xTicks = useMemo(
    () => timeAxisTicks(actualFrom, actualTo, narrow ? 4 : 7),
    [actualFrom, actualTo, narrow],
  );

  const maxBucketSwitch = useMemo(() => {
    if (!data || data.bucket_switches.length === 0) return 0;
    return Math.max(...data.bucket_switches);
  }, [data]);

  const earliestMs = data?.earliest_ms ?? null;
  const canStepOlder = earliestMs === null || actualFrom > earliestMs;
  const canStepNewer = panOffsetMs > 0;

  const handleSelectWindow = (days: number) => {
    setWindowOverride({ base: settingDays, days });
    setHover(null);
  };

  const handleStepOlder = () => {
    const step = Math.round(spanMs / 2);
    setPanOffsetMs((prev) => {
      const next = prev + step;
      if (earliestMs !== null) {
        const maxOffset = Math.max(0, liveAnchorMs - (earliestMs + spanMs));
        return Math.min(next, maxOffset > 0 ? maxOffset + Math.round(DAY_MS) : next);
      }
      return next;
    });
    setHover(null);
  };

  const handleStepNewer = () => {
    const step = Math.round(spanMs / 2);
    setPanOffsetMs((prev) => Math.max(0, prev - step));
    setHover(null);
  };

  const handleJumpLatest = () => {
    setLiveAnchorMs(Math.floor(Date.now() / 60_000) * 60_000);
    setPanOffsetMs(0);
    setHover(null);
  };

  const selectedSeries: FeedIdentitySeries | null = useMemo(
    () => (selectedFeed && data ? data.feeds.find((f) => f.feed === selectedFeed) ?? null : null),
    [selectedFeed, data],
  );

  const totalChangedFeeds = useMemo(() => (data ? data.feeds.filter((f) => f.changed).length : 0), [data]);
  const totalUnmatched = useMemo(
    () => (data ? data.feeds.reduce((acc, f) => acc + f.unmatched_templates, 0) : 0),
    [data],
  );
  const totalUnparsed = useMemo(
    () => (data ? data.feeds.reduce((acc, f) => acc + f.unparsed_templates, 0) : 0),
    [data],
  );
  const totalTemplates = useMemo(
    () => (data ? data.feeds.reduce((acc, f) => acc + f.total_templates, 0) : 0),
    [data],
  );

  const hoverText = useMemo(() => {
    if (!hover || !data) return null;
    const bStart = actualFrom + hover.bucket * actualBucketMs;
    const bEnd = bStart + actualBucketMs;
    if (hover.rowIndex === -1) {
      const count = data.bucket_switches[hover.bucket] ?? 0;
      const names = switchingFeedsPerBucket[hover.bucket] ?? [];
      return formatSwitchBucketTooltip(count, names, bStart, bEnd);
    }
    const feed = visibleFeeds[hover.rowIndex];
    if (!feed) return null;
    const cell = cellsByFeed.get(feed.feed)?.[hover.bucket];
    if (!cell) return null;
    return formatFeedBucketTooltip(feed, cell, bStart, bEnd);
  }, [hover, data, actualFrom, actualBucketMs, switchingFeedsPerBucket, visibleFeeds, cellsByFeed]);

  const bucketW = innerW / Math.max(1, actualBuckets);

  const handlePointerMove = (rowIndex: number, e: React.MouseEvent<SVGElement>) => {
    const svg = e.currentTarget.ownerSVGElement ?? (e.currentTarget as unknown as SVGSVGElement);
    const rect = svg.getBoundingClientRect();
    const localX = e.clientX - rect.left - labelW;
    if (localX < 0 || localX > innerW) {
      setHover(null);
      return;
    }
    const bucket = bucketIndexAtX(localX, innerW, actualBuckets);
    setHover({ rowIndex, bucket, clientX: e.clientX - rect.left, clientY: e.clientY - rect.top });
  };

  return (
    <div ref={ref} className="w-full min-w-0 space-y-3" data-visual="coinbase-identity">
      {/* Toolbar: window zoom, older/newer pan, changed-only toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Receive-time window">
          {WINDOW_PRESETS.map((d) => {
            const active = windowDays === d;
            return (
              <button
                key={d}
                type="button"
                onClick={() => handleSelectWindow(d)}
                aria-pressed={active}
                className={`rounded border px-2 py-1 transition-colors ${
                  active
                    ? "border-foreground/40 bg-foreground text-background font-medium"
                    : "border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                {d}d
              </button>
            );
          })}
          <span className="mx-0.5 text-border" aria-hidden="true">|</span>
          <button
            type="button"
            onClick={handleStepOlder}
            disabled={!canStepOlder}
            className="rounded border border-border bg-card px-2 py-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
          >
            ← Older
          </button>
          <button
            type="button"
            onClick={handleStepNewer}
            disabled={!canStepNewer}
            className="rounded border border-border bg-card px-2 py-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
          >
            Newer →
          </button>
          {!liveEdge && (
            <button
              type="button"
              onClick={handleJumpLatest}
              className="rounded border border-border bg-card px-2 py-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              Latest
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setChangedOverride({ base: s.changedOnly, value: !changedOnly })}
            aria-pressed={changedOnly}
            className={`rounded border px-2.5 py-1 transition-colors ${
              changedOnly
                ? "border-amber-500/60 bg-amber-500/15 text-foreground font-medium"
                : "border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground"
            }`}
          >
            Changed only{data ? ` (${totalChangedFeeds})` : ""}
          </button>
          {data && !data.complete && !error && (
            <span className="text-muted-foreground tabular-nums">
              Loading history… {data.hours_loaded}/{data.hours_total}h
            </span>
          )}
        </div>
      </div>

      {/* Partial-load error banner when some slices loaded before a failure or retry cap */}
      {error && data && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-foreground"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={retry}
            className="rounded border border-border bg-card px-2.5 py-0.5 text-xs text-foreground hover:bg-muted"
          >
            Retry
          </button>
        </div>
      )}

      {/* Status states */}
      {loading && !data ? (
        <VisualMessage>Loading coinbase identity history…</VisualMessage>
      ) : error && !data ? (
        <VisualMessage>
          <div className="flex flex-col items-center gap-2 text-center">
            <span>{error}</span>
            <button
              type="button"
              onClick={retry}
              className="rounded border border-border bg-card px-3 py-1 text-xs text-foreground hover:bg-muted"
            >
              Retry
            </button>
          </div>
        </VisualMessage>
      ) : !data || data.feeds.length === 0 ? (
        <VisualMessage>
          {data && !data.complete
            ? `Loading coinbase identity slices (${data.hours_loaded} of ${data.hours_total} hours)…`
            : "No templates recorded in this receive-time window."}
        </VisualMessage>
      ) : visibleFeeds.length === 0 ? (
        <VisualMessage>
          No feeds changed coinbase identity or split across connections in this {windowDays}-day window.
        </VisualMessage>
      ) : (
        <>
          {/* Compact headline summary */}
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span>
              <strong className="text-foreground font-medium">{totalChangedFeeds}</strong> of{" "}
              <strong className="text-foreground font-medium">{data.feeds.length}</strong> feeds changed or split ·{" "}
              {formatUtcFull(actualFrom)} – {formatUtcFull(actualTo)}
            </span>
            <span>
              {totalTemplates.toLocaleString("en-US")} templates
              {totalUnmatched > 0 ? ` · ${totalUnmatched.toLocaleString("en-US")} unmatched` : ""}
              {totalUnparsed > 0 ? ` · ${totalUnparsed.toLocaleString("en-US")} unparsed` : ""}
            </span>
          </div>

          {/* Shared receive-time SVG chart */}
          <div className="relative w-full min-w-0">
            <svg
              width={labelW + innerW + sumW}
              height={totalHeight}
              viewBox={`0 0 ${labelW + innerW + sumW} ${totalHeight}`}
              className="block max-w-full text-foreground select-none"
              role="img"
              aria-labelledby={`${instanceKey}-desc`}
              onPointerLeave={() => setHover(null)}
            >
              <desc id={`${instanceKey}-desc`}>
                {`Coinbase-tag identity over time for ${visibleFeeds.length} feeds from ${formatUtcFull(actualFrom)} to ${formatUtcFull(actualTo)}. ${totalChangedFeeds} feeds changed identity or split across connections.`}
              </desc>

              {/* Top row: count of feeds changing identity per bucket */}
              <g transform={`translate(0, ${switchTopY})`}>
                {!narrow ? (
                  <text
                    x={0}
                    y={SWITCH_ROW_H - 12}
                    className="fill-muted-foreground text-[11px]"
                  >
                    Feeds changing
                  </text>
                ) : (
                  <text
                    x={0}
                    y={-4}
                    className="fill-muted-foreground text-[10px]"
                  >
                    {`Feeds changing per bucket (peak ${maxBucketSwitch})`}
                  </text>
                )}

                <g transform={`translate(${labelW}, 0)`}>
                  <rect
                    x={0}
                    y={4}
                    width={innerW}
                    height={SWITCH_ROW_H - 8}
                    rx={2}
                    fill="currentColor"
                    fillOpacity={0.04}
                  />
                  {data.bucket_switches.map((cnt, b) => {
                    if (cnt <= 0) return null;
                    const barH = Math.max(3, ((SWITCH_ROW_H - 10) * cnt) / Math.max(1, maxBucketSwitch));
                    return (
                      <rect
                        key={b}
                        x={b * bucketW}
                        y={SWITCH_ROW_H - 4 - barH}
                        width={Math.max(1.5, bucketW - 0.5)}
                        height={barH}
                        fill={SWITCH_BAR_COLOR}
                        fillOpacity={hover?.rowIndex === -1 && hover.bucket === b ? 1 : 0.85}
                      />
                    );
                  })}
                  <rect
                    x={0}
                    y={0}
                    width={innerW}
                    height={SWITCH_ROW_H}
                    fill="transparent"
                    style={{ cursor: "crosshair" }}
                    onPointerMove={(e) => handlePointerMove(-1, e)}
                    onClick={(e) => handlePointerMove(-1, e)}
                  />
                </g>

                {!narrow && (
                  <text
                    x={labelW + innerW + 8}
                    y={SWITCH_ROW_H - 12}
                    className="fill-muted-foreground text-[11px] tabular-nums"
                  >
                    {maxBucketSwitch > 0 ? `peak ${maxBucketSwitch}` : "0 switches"}
                  </text>
                )}
              </g>

              {/* Divider */}
              <line
                x1={labelW}
                x2={labelW + innerW}
                y1={feedTopY - DIVIDER_H / 2}
                y2={feedTopY - DIVIDER_H / 2}
                stroke="currentColor"
                strokeOpacity={0.14}
              />

              {/* Subtle vertical gridlines aligned to receive-time ticks */}
              <g transform={`translate(${labelW}, 0)`} aria-hidden="true">
                {xTicks.map((t) => {
                  const tx = xScale(t);
                  return (
                    <line
                      key={t}
                      x1={tx}
                      x2={tx}
                      y1={switchTopY + 4}
                      y2={plotBottomY}
                      stroke="currentColor"
                      strokeOpacity={0.07}
                      strokeDasharray="2 3"
                    />
                  );
                })}
              </g>

              {/* Active bucket hover vertical hairline */}
              {hover && (
                <rect
                  x={labelW + hover.bucket * bucketW}
                  y={switchTopY + 2}
                  width={Math.max(1.5, bucketW)}
                  height={plotBottomY - switchTopY - 2}
                  fill="currentColor"
                  fillOpacity={0.08}
                  pointerEvents="none"
                />
              )}

              {/* Per-feed identity strips */}
              {visibleFeeds.map((feed, idx) => {
                const y = feedTopY + idx * rowH;
                const stripY = narrow ? y + 18 : y + (rowH - BAR_H) / 2;
                const marks = marksByFeed.get(feed.feed);
                const isSelected = selectedFeed === feed.feed;
                const summaryText = formatFeedSummary(feed, narrow);

                return (
                  <g
                    key={feed.feed}
                    className="cursor-pointer"
                    onClick={() => setSelectedFeed((prev) => (prev === feed.feed ? null : feed.feed))}
                  >
                    {/* Selected highlight */}
                    {isSelected && (
                      <rect
                        x={0}
                        y={y + 1}
                        width={labelW + innerW + sumW}
                        height={rowH - 2}
                        rx={3}
                        fill="currentColor"
                        fillOpacity={0.07}
                      />
                    )}

                    {/* Feed label */}
                    {narrow ? (
                      <>
                        <text
                          x={2}
                          y={y + 13}
                          className="fill-foreground text-[11px] font-medium"
                        >
                          {feed.feed}
                        </text>
                        <text
                          x={innerW - 2}
                          y={y + 13}
                          textAnchor="end"
                          className="fill-muted-foreground text-[10px] tabular-nums"
                        >
                          {summaryText}
                        </text>
                      </>
                    ) : (
                      <text
                        x={4}
                        y={y + rowH / 2 + 4}
                        className="fill-foreground text-[12px]"
                      >
                        {feed.feed.length > 18 ? `${feed.feed.slice(0, 17)}…` : feed.feed}
                      </text>
                    )}

                    {/* Strip track (gaps show as empty track) */}
                    <g transform={`translate(${labelW}, ${stripY})`}>
                      <rect
                        x={0}
                        y={0}
                        width={innerW}
                        height={BAR_H}
                        rx={2}
                        fill="currentColor"
                        fillOpacity={0.07}
                      />

                      {/* Uniform runs merged into minimal <rect> marks */}
                      {marks?.uniformRuns.map((run) => {
                        const rx = run.startBucket * bucketW;
                        const rw = Math.max(1.5, (run.endBucket - run.startBucket + 1) * bucketW);
                        return (
                          <rect
                            key={`${run.startBucket}-${run.endBucket}`}
                            x={rx}
                            y={0}
                            width={rw}
                            height={BAR_H}
                            fill={identityColor(run.identity, run.unparsed)}
                            fillOpacity={run.unparsed ? 0.45 : run.identity === null ? 0.65 : 0.9}
                          />
                        );
                      })}

                      {/* Split buckets: stacked proportional bands by connection share */}
                      {marks?.splitCells.map((cell) => {
                        const cx = cell.bucket * bucketW;
                        const cw = Math.max(2, bucketW);
                        let offset = 0;
                        return (
                          <g key={`split-${cell.bucket}`}>
                            {cell.slices.map((sl, si) => {
                              const sh = Math.max(1.5, sl.share * BAR_H);
                              const sy = offset;
                              offset += sh;
                              return (
                                <rect
                                  key={si}
                                  x={cx}
                                  y={sy}
                                  width={cw}
                                  height={Math.min(sh, Math.max(0, BAR_H - sy))}
                                  fill={identityColor(sl.identity, sl.unparsed)}
                                  fillOpacity={sl.unparsed ? 0.5 : sl.identity === null ? 0.7 : 0.95}
                                />
                              );
                            })}
                          </g>
                        );
                      })}

                      {/* Transparent hover/tap hit target */}
                      <rect
                        x={0}
                        y={-4}
                        width={innerW}
                        height={BAR_H + 8}
                        fill="transparent"
                        onPointerMove={(e) => handlePointerMove(idx, e)}
                      />
                    </g>

                    {/* Desktop right summary */}
                    {!narrow && (
                      <text
                        x={labelW + innerW + 8}
                        y={y + rowH / 2 + 4}
                        className={`text-[11px] tabular-nums ${
                          feed.changed ? "fill-amber-600 dark:fill-amber-400 font-medium" : "fill-muted-foreground"
                        }`}
                      >
                        {summaryText.length > 18 ? `${summaryText.slice(0, 17)}…` : summaryText}
                      </text>
                    )}
                  </g>
                );
              })}

              {/* Shared receive-time X-axis */}
              <g transform={`translate(${labelW}, ${plotBottomY})`}>
                <line x1={0} x2={innerW} y1={0} y2={0} stroke="currentColor" strokeOpacity={0.2} />
                {xTicks.map((t) => {
                  const tx = xScale(t);
                  return (
                    <g key={t} transform={`translate(${tx}, 0)`}>
                      <line y1={0} y2={4} stroke="currentColor" strokeOpacity={0.35} />
                      <text
                        y={16}
                        textAnchor={tx < 30 ? "start" : tx > innerW - 30 ? "end" : "middle"}
                        className="fill-muted-foreground text-[10px] tabular-nums"
                      >
                        {formatUtcTick(t, actualTo - actualFrom)}
                      </text>
                    </g>
                  );
                })}
              </g>
            </svg>

            {/* Floating plain-text tooltip clamped inside the chart container (never HTML) */}
            {hover && hoverText && (
              <div
                role="status"
                className="pointer-events-none absolute z-20 max-w-[min(320px,calc(100%-16px))] rounded-md border border-border bg-card text-card-foreground px-2.5 py-2 text-xs shadow-md whitespace-pre-line break-words"
                style={{
                  left: Math.max(8, Math.min(hover.clientX + 12, Math.max(8, (width || 360) - 280))),
                  top: Math.max(8, hover.clientY - 12),
                }}
              >
                {hoverText}
              </div>
            )}
          </div>

          {/* Expanded per-connection breakdown for selected feed */}
          {selectedSeries && (
            <div className="rounded-md border border-border bg-muted/25 p-3 text-xs space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-medium text-foreground">
                  {selectedSeries.feed} · {selectedSeries.connections.length}{" "}
                  {selectedSeries.connections.length === 1 ? "connection" : "connections"}
                  {selectedSeries.switches > 0
                    ? ` · ${selectedSeries.switches} ${selectedSeries.switches === 1 ? "switch" : "switches"}`
                    : ""}
                  {selectedSeries.split ? " · split across connections" : ""}
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedFeed(null)}
                  className="rounded border border-border bg-card px-2 py-0.5 text-muted-foreground hover:text-foreground"
                >
                  Close
                </button>
              </div>

              {/* Per-connection mini strips on the same receive-time axis */}
              <div className="space-y-1.5">
                {selectedSeries.connections.map((conn) => {
                  const connKey = `${conn.site}/${conn.replica}`;
                  const connCells = bucketizeConnection(conn, actualFrom, actualTo, actualBuckets);
                  const connMarks = buildStripMarks(connCells);
                  const miniW = Math.max(160, Math.min(innerW, (width || 360) - 32));
                  const miniBucketW = miniW / Math.max(1, actualBuckets);
                  return (
                    <div key={connKey} className="space-y-0.5">
                      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                        <span className="font-mono text-foreground">{connKey}</span>
                        <span className="tabular-nums">
                          {conn.total_templates.toLocaleString("en-US")} templates · {conn.segments.length}{" "}
                          {conn.segments.length === 1 ? "run" : "runs"}
                        </span>
                      </div>
                      <svg
                        width={miniW}
                        height={10}
                        viewBox={`0 0 ${miniW} 10`}
                        className="block max-w-full text-foreground"
                        role="img"
                      >
                        <desc>{`${selectedSeries.feed} connection ${connKey} identity runs`}</desc>
                        <rect x={0} y={0} width={miniW} height={10} rx={2} fill="currentColor" fillOpacity={0.08} />
                        {connMarks.uniformRuns.map((run) => (
                          <rect
                            key={`${run.startBucket}-${run.endBucket}`}
                            x={run.startBucket * miniBucketW}
                            y={0}
                            width={Math.max(1.5, (run.endBucket - run.startBucket + 1) * miniBucketW)}
                            height={10}
                            fill={identityColor(run.identity, run.unparsed)}
                            fillOpacity={run.unparsed ? 0.45 : run.identity === null ? 0.65 : 0.9}
                          />
                        ))}
                        {connMarks.splitCells.map((cell) => {
                          let off = 0;
                          return (
                            <g key={`sp-${cell.bucket}`}>
                              {cell.slices.map((sl, si) => {
                                const sh = Math.max(1.5, sl.share * 10);
                                const sy = off;
                                off += sh;
                                return (
                                  <rect
                                    key={si}
                                    x={cell.bucket * miniBucketW}
                                    y={sy}
                                    width={Math.max(2, miniBucketW)}
                                    height={Math.min(sh, Math.max(0, 10 - sy))}
                                    fill={identityColor(sl.identity, sl.unparsed)}
                                  />
                                );
                              })}
                            </g>
                          );
                        })}
                      </svg>
                    </div>
                  );
                })}
              </div>

              {/* Run-length segments table (capped to 40 most recent runs for DOM safety) */}
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[11px] tabular-nums">
                  <thead>
                    <tr className="border-b border-border text-muted-foreground">
                      <th className="py-1 pr-2 font-normal">Connection</th>
                      <th className="py-1 pr-2 font-normal">Identity</th>
                      <th className="py-1 pr-2 font-normal">Receive window (UTC)</th>
                      <th className="py-1 pr-2 font-normal text-right">Templates</th>
                      <th className="py-1 font-normal">Sample raw tag</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedSeries.connections
                      .flatMap((c) =>
                        c.segments.map((seg) => ({
                          conn: `${c.site}/${c.replica}`,
                          seg,
                        })),
                      )
                      .sort((a, b) => b.seg.to - a.seg.to)
                      .slice(0, 40)
                      .map((row, idx) => (
                        <tr key={`${row.conn}-${row.seg.from}-${idx}`} className="border-b border-border/40">
                          <td className="py-1 pr-2 font-mono whitespace-nowrap">{row.conn}</td>
                          <td className="py-1 pr-2 whitespace-nowrap">
                            <span
                              className="mr-1.5 inline-block h-2 w-2 rounded-sm align-middle"
                              style={{ background: identityColor(row.seg.identity, Boolean(row.seg.unparsed)) }}
                            />
                            {identityLabel(row.seg.identity, Boolean(row.seg.unparsed))}
                          </td>
                          <td className="py-1 pr-2 whitespace-nowrap text-muted-foreground">
                            {formatUtcFull(row.seg.from)} – {formatUtcFull(row.seg.to)}
                          </td>
                          <td className="py-1 pr-2 text-right whitespace-nowrap">
                            {row.seg.count.toLocaleString("en-US")}
                          </td>
                          <td className="py-1 font-mono text-muted-foreground break-all">
                            {row.seg.raw_tag ?? "—"}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Legend */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-1 text-xs text-muted-foreground">
            {legend.identities.map((id) => (
              <span key={id} className="inline-flex items-center gap-1.5">
                <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: identityColor(id) }} />
                <span>{id}</span>
              </span>
            ))}
            {legend.overflowCount > 0 && <span>+{legend.overflowCount} more</span>}
            {legend.hasUnmatched && (
              <span
                className="inline-flex items-center gap-1.5"
                {...tipAttrs("Coinbase text did not match any known pool tag or regex; raw text shown on hover")}
              >
                <span
                  className="inline-block h-2.5 w-2.5 rounded-sm opacity-70"
                  style={{ background: UNMATCHED_COLOR }}
                />
                <span>Unmatched</span>
              </span>
            )}
            {legend.hasUnparsed && (
              <span
                className="inline-flex items-center gap-1.5"
                {...tipAttrs("Coinbase failed strict parsing even after unique extranonce2 length repair")}
              >
                <span
                  className="inline-block h-2.5 w-2.5 rounded-sm opacity-50"
                  style={{ background: UNPARSED_COLOR }}
                />
                <span>Unparsed</span>
              </span>
            )}
            <span
              className="inline-flex items-center gap-1.5"
              {...tipAttrs("No templates received from this feed during the bucket")}
            >
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-foreground/10 border border-border/60" />
              <span>Gap</span>
            </span>
          </div>
        </>
      )}

      {/* Honest caveat / methodology footer */}
      <p className="text-xs text-muted-foreground leading-relaxed">{METHODOLOGY_NOTE}</p>
    </div>
  );
}
