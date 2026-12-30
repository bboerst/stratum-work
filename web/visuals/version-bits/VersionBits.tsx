"use client";

import React, { useMemo, useState } from "react";
import * as d3 from "d3";
import type { SettingsOf, VisualProps } from "../framework/types";
import { useVersionBits } from "../framework/data";
import { poolColor } from "../framework/poolColors";
import { useElementWidth } from "../framework/useElementWidth";
import { VisualMessage } from "../framework/VisualFrame";
import { InfoTip } from "@/components/TouchTooltip";
import { svgTipAttrs } from "@/lib/touchTooltip";
import { usePerfGate } from "@/lib/perfReady";
import {
  CLASS_META,
  EPOCH_BLOCKS,
  SPECIAL_BIT_CLASSES,
  SPECIAL_ROLLED_VALUES,
  TOTAL_ROLLED_VALUES,
  VERSION_BIT_CLASSES,
  specialCount,
  type VersionBitsRange,
} from "@/lib/versionBits";
import {
  CLASS_COLORS,
  EXPECTED_SPECIAL_PCT,
  MISSING_FILL_OPACITY,
  OTHER_FILL_OPACITY,
  buildEpochPoolRows,
  buildEpochTrend,
  classSegmentTooltip,
  defaultVersionBitsEpoch,
  epochBarTooltip,
  epochOptionLabel,
  fmtPct,
  formatEpochDates,
  formatEpochHeights,
  poolRowTooltip,
  sliceEpochs,
  trendTickIndices,
  type PoolClassRow,
  type VersionBitsSort,
} from "./selectors";
import type { versionBitsSettings } from "./settings";
import s from "./VersionBits.module.css";

type Settings = SettingsOf<typeof versionBitsSettings>;

const ROW_H = 26;
const BAR_H = 15;
const NETWORK_GAP = 14;
const POOL_TOP = 18;
const POOL_BOTTOM = 24;
const NARROW_W = 480;

const TREND_TOP = 14;
const TREND_PLOT_H = 104;
const TREND_BOTTOM = 24;

const fmtInt = (n: number) => n.toLocaleString("en-US");

export default function VersionBits({ settings, instanceKey }: VisualProps<typeof versionBitsSettings>) {
  const cfg = settings as Settings;
  const range = cfg.range as VersionBitsRange;
  const sort = cfg.sort as VersionBitsSort;
  const minBlocks = Number(cfg.minBlocks);

  const { data, loading, missing, error, retry } = useVersionBits("all");
  const { ref, width } = useElementWidth<HTMLDivElement>(720);
  const [pickedEpoch, setPickedEpoch] = useState<number | null>(null);
  const [pinnedPool, setPinnedPool] = useState<string | null>(null);

  const settled = !loading;
  usePerfGate("version-bits", settled);

  const visibleEpochs = useMemo(() => (data ? sliceEpochs(data.epochs, range) : []), [data, range]);
  const newestFirstEpochs = useMemo(() => [...visibleEpochs].reverse(), [visibleEpochs]);

  const activeEpoch = useMemo(() => {
    if (visibleEpochs.length === 0) return null;
    if (pickedEpoch !== null) {
      const found = visibleEpochs.find((ep) => ep.epoch === pickedEpoch);
      if (found) return found;
    }
    return defaultVersionBitsEpoch(visibleEpochs);
  }, [visibleEpochs, pickedEpoch]);

  const poolSummary = useMemo(
    () => (activeEpoch ? buildEpochPoolRows(activeEpoch, sort, minBlocks) : null),
    [activeEpoch, sort, minBlocks],
  );

  // Clear pinned pool if it does not appear anywhere in the visible range.
  const activePinnedPool = useMemo(() => {
    if (!pinnedPool || visibleEpochs.length === 0) return null;
    return visibleEpochs.some((ep) => ep.pools.some((p) => p.pool === pinnedPool)) ? pinnedPool : null;
  }, [pinnedPool, visibleEpochs]);

  const trend = useMemo(
    () => buildEpochTrend(visibleEpochs, activePinnedPool),
    [visibleEpochs, activePinnedPool],
  );

  // Always keep the measured container mounted so useElementWidth binds on first render.
  if (loading) {
    return (
      <div ref={ref} className={s.root}>
        <VisualMessage>Loading block header version classes…</VisualMessage>
      </div>
    );
  }
  if (error && !data) {
    return (
      <div ref={ref} className={s.root}>
        <VisualMessage>
          <div className="flex flex-col items-center gap-2 text-center" role="alert">
            <span>{error}</span>
            <button type="button" onClick={retry} className={s.clearBtn}>
              Retry
            </button>
          </div>
        </VisualMessage>
      </div>
    );
  }
  if (missing || !data || !activeEpoch || !poolSummary) {
    return (
      <div ref={ref} className={s.root}>
        <VisualMessage>No stored active-chain blocks are available yet.</VisualMessage>
      </div>
    );
  }

  const epochIdx = visibleEpochs.indexOf(activeEpoch);
  const prevEpoch = epochIdx > 0 ? visibleEpochs[epochIdx - 1] : null;
  const nextEpoch = epochIdx >= 0 && epochIdx < visibleEpochs.length - 1 ? visibleEpochs[epochIdx + 1] : null;

  const w = Math.max(240, width);
  const narrow = w < NARROW_W;

  // Per-pool horizontal 100% stacked bar geometry (strictly bounded within container width `w`).
  const poolLeft = narrow ? 92 : 148;
  const poolRight = narrow ? 48 : 96;
  const poolInnerW = Math.max(84, w - poolLeft - poolRight);
  const maxLabelChars = narrow ? 11 : 19;
  const trunc = (name: string) => (name.length > maxLabelChars ? `${name.slice(0, maxLabelChars - 1)}…` : name);

  const poolRows = poolSummary.rows;
  const poolsPlotH = poolRows.length * ROW_H;
  const networkY = POOL_TOP + poolsPlotH + NETWORK_GAP;
  const poolSvgH = networkY + ROW_H + POOL_BOTTOM;

  const xShare = d3.scaleLinear().domain([0, 1]).range([0, poolInnerW]);
  const xTicks = narrow ? [0, 0.25, 0.5, 1] : [0, 0.2, 0.4, 0.6, 0.8, 1];

  // Epoch trend strip geometry
  const trendLeft = narrow ? 32 : 38;
  const trendRight = 8;
  const trendInnerW = Math.max(120, w - trendLeft - trendRight);
  const trendSvgH = TREND_TOP + TREND_PLOT_H + TREND_BOTTOM;
  const yTrend = d3.scaleLinear().domain([0, 1]).range([TREND_PLOT_H, 0]);
  const xTrend = d3
    .scaleBand<number>()
    .domain(trend.map((t) => t.epoch))
    .range([0, trendInnerW])
    .paddingInner(trend.length > 40 ? 0.14 : 0.22)
    .paddingOuter(0.06);
  const tickIndices = trendTickIndices(trend.length, narrow ? 3 : 7);

  const poolDescId = `${instanceKey}-pools-desc`;
  const trendDescId = `${instanceKey}-trend-desc`;

  const togglePool = (row: PoolClassRow) => {
    if (row.isRollup || row.isNetwork) return;
    setPinnedPool((prev) => (prev === row.key ? null : row.key));
  };

  const renderPoolRow = (row: PoolClassRow, yTop: number) => {
    const cy = yTop + ROW_H / 2;
    const barY = yTop + (ROW_H - BAR_H) / 2;
    const clickable = !row.isRollup && !row.isNetwork;
    const isPinned = clickable && activePinnedPool === row.key;

    // Stacked segments: [boundary, top4, single_low, other] scaled by total blocks (so missing_version reads as a gap)
    const denom = row.blocks > 0 ? row.blocks : 1;
    let cursor = 0;
    const segs = VERSION_BIT_CLASSES.map((cls) => {
      const frac = row.counts[cls] / denom;
      const x0 = xShare(cursor);
      const x1 = xShare(cursor + frac);
      cursor += frac;
      return { cls, x: x0, w: Math.max(0, x1 - x0), count: row.counts[cls] };
    });
    const missingX = xShare(cursor);
    const missingW = Math.max(0, xShare(1) - missingX);

    const rowTip = poolRowTooltip(row, activeEpoch);
    const rightSummary = narrow
      ? fmtPct(row.shares.special, 0)
      : `${fmtPct(row.shares.special)} · ${fmtInt(row.blocks)}`;

    return (
      <g
        key={row.key}
        onClick={clickable ? () => togglePool(row) : undefined}
        style={clickable ? { cursor: "pointer" } : undefined}
      >
        {isPinned && (
          <rect
            x={-poolLeft}
            y={yTop + 1}
            width={w}
            height={ROW_H - 2}
            fill="currentColor"
            fillOpacity={0.07}
            pointerEvents="none"
          />
        )}

        {/* Pool dot (identity only; bar encoding is identical across every pool) */}
        {!row.isRollup && !row.isNetwork && (
          <circle cx={-poolLeft + 5} cy={cy} r={3.5} fill={poolColor(row.label)} />
        )}

        {/* Row label */}
        <text
          x={-8}
          y={cy}
          dy="0.35em"
          textAnchor="end"
          fontSize={narrow ? 11 : 12}
          fontWeight={row.isNetwork || isPinned ? 600 : 400}
          fill="currentColor"
          opacity={row.isRollup ? 0.78 : 1}
          {...svgTipAttrs(rowTip)}
        >
          {trunc(row.label)}
        </text>

        {/* Stacked class segments */}
        {segs.map((seg) =>
          seg.count > 0 && seg.w > 0 ? (
            <rect
              key={seg.cls}
              x={seg.x}
              y={barY}
              width={Math.max(1, seg.w)}
              height={BAR_H}
              fill={CLASS_COLORS[seg.cls]}
              fillOpacity={seg.cls === "other" ? OTHER_FILL_OPACITY : 0.92}
              stroke={seg.cls === "other" ? "currentColor" : "none"}
              strokeOpacity={seg.cls === "other" ? 0.16 : 0}
              strokeWidth={0.5}
              {...svgTipAttrs(classSegmentTooltip(row, seg.cls, activeEpoch))}
            />
          ) : null,
        )}

        {/* Blocks missing a stored header version (explicitly shown, never dropped silently) */}
        {row.missing_version > 0 && missingW > 0 && (
          <rect
            x={missingX}
            y={barY}
            width={Math.max(1, missingW)}
            height={BAR_H}
            fill="currentColor"
            fillOpacity={MISSING_FILL_OPACITY}
            stroke="currentColor"
            strokeOpacity={0.35}
            strokeDasharray="2 2"
            strokeWidth={0.75}
            {...svgTipAttrs(
              `${row.label}: ${fmtInt(row.missing_version)} of ${fmtInt(row.blocks)} blocks without a stored header version`,
            )}
          />
        )}

        {/* Right-hand 31-value block share & count */}
        <text
          x={poolInnerW + 8}
          y={cy}
          dy="0.35em"
          fontSize={11}
          fontWeight={row.isNetwork ? 600 : 400}
          fill="currentColor"
          opacity={row.isNetwork ? 0.95 : 0.8}
          className={s.tabular}
          {...svgTipAttrs(rowTip)}
        >
          {rightSummary}
        </text>
      </g>
    );
  };

  const epochSpecialCount = specialCount(activeEpoch.counts);
  const epochMeasured = activeEpoch.blocks - activeEpoch.missing_version;
  const epochSpecialShare = epochMeasured > 0 ? epochSpecialCount / epochMeasured : 0;

  return (
    <div ref={ref} className={s.root}>
      {/* Epoch selector toolbar */}
      <div className={s.toolbar}>
        <div className={s.epochGroup}>
          <label htmlFor={`${instanceKey}-epoch`} className={s.epochLabel}>
            Difficulty epoch
          </label>
          <div className={s.epochControls}>
            <button
              type="button"
              className={s.stepBtn}
              disabled={!prevEpoch}
              onClick={() => prevEpoch && setPickedEpoch(prevEpoch.epoch)}
              aria-label="Previous difficulty epoch"
              title="Previous difficulty epoch"
            >
              ‹
            </button>
            <select
              id={`${instanceKey}-epoch`}
              aria-label="Difficulty epoch"
              className={s.epochSelect}
              value={activeEpoch.epoch}
              onChange={(e) => setPickedEpoch(Number(e.target.value))}
            >
              {newestFirstEpochs.map((ep) => (
                <option key={ep.epoch} value={ep.epoch}>
                  {epochOptionLabel(ep)}
                </option>
              ))}
            </select>
            <button
              type="button"
              className={s.stepBtn}
              disabled={!nextEpoch}
              onClick={() => nextEpoch && setPickedEpoch(nextEpoch.epoch)}
              aria-label="Next difficulty epoch"
              title="Next difficulty epoch"
            >
              ›
            </button>
          </div>
          <InfoTip
            text={`Blocks ${formatEpochHeights(activeEpoch)} · ${formatEpochDates(activeEpoch.first_time_ms, activeEpoch.last_time_ms)} · ${fmtInt(activeEpoch.blocks)} of ${fmtInt(EPOCH_BLOCKS)} blocks`}
          >
            <span className={`${s.epochLabel} ${s.tabular}`}>
              {fmtInt(activeEpoch.blocks)} blocks{activeEpoch.complete ? "" : " (in progress)"}
            </span>
          </InfoTip>
        </div>
      </div>

      {/* Four-class legend */}
      <div className={s.legend}>
        {VERSION_BIT_CLASSES.map((cls) => {
          const meta = CLASS_META[cls];
          const tip = `${meta.label}: ${meta.maskDescription} (${fmtInt(meta.valueCount)} of ${fmtInt(TOTAL_ROLLED_VALUES)} rolled values; uniform chance ${meta.expectedPct < 0.1 ? `${meta.expectedPct.toFixed(4)}%` : `${meta.expectedPct.toFixed(2)}%`})`;
          return (
            <InfoTip key={cls} text={tip}>
              <span className={s.legendItem}>
                <span
                  className={`${s.swatch} ${cls === "other" ? s.swatchOther : ""}`}
                  aria-hidden="true"
                  style={cls === "other" ? undefined : { background: CLASS_COLORS[cls] }}
                />
                <span>{meta.shortLabel}</span>
              </span>
            </InfoTip>
          );
        })}
      </div>

      {/* Explicit non-attribution caveat */}
      <p className={s.caveat}>
        Observed from active-chain block headers (<code>nVersion</code> bits 13–28). Shows version-bit patterns only —
        not hardware or firmware. Right column shows combined block share in the {SPECIAL_ROLLED_VALUES} exact values
        ({EXPECTED_SPECIAL_PCT.toFixed(2)}% expected by chance).
      </p>

      {/* Primary chart: per-pool block share in the selected 2,016-block epoch (per pool first, network total second) */}
      <div className={s.chartBlock}>
        <svg width={w} height={poolSvgH} role="img" aria-labelledby={poolDescId} className={s.svg}>
          <desc id={poolDescId}>
            Per-pool block share of rolled BIP320 version-bit classes in difficulty epoch {activeEpoch.epoch} (blocks{" "}
            {formatEpochHeights(activeEpoch)}, {fmtInt(activeEpoch.blocks)} blocks): {fmtInt(epochSpecialCount)} blocks
            ({fmtPct(epochSpecialShare)}) fall in the {SPECIAL_ROLLED_VALUES} exact values across boundary masks, top 4
            bits only, and single low bit, with the remaining blocks in other values. Network total sits below the
            per-pool rows.
          </desc>

          <g transform={`translate(${poolLeft},0)`}>
            {/* Vertical grid lines & axis ticks */}
            {xTicks.map((t) => {
              const gx = xShare(t);
              return (
                <g key={t} transform={`translate(${gx},0)`}>
                  <line
                    y1={POOL_TOP - 4}
                    y2={networkY + ROW_H}
                    stroke="currentColor"
                    strokeOpacity={t === 0 || t === 1 ? 0.25 : 0.12}
                  />
                  <text
                    y={networkY + ROW_H + 14}
                    textAnchor={t === 0 ? "start" : t === 1 ? "end" : "middle"}
                    fontSize={10}
                    fill="currentColor"
                    opacity={0.7}
                    className={s.tabular}
                  >
                    {`${Math.round(t * 100)}%`}
                  </text>
                </g>
              );
            })}

            <text
              x={poolInnerW + 8}
              y={POOL_TOP - 6}
              fontSize={10}
              fill="currentColor"
              opacity={0.65}
            >
              {narrow ? "31-val" : "31-val · blocks"}
            </text>

            {/* Per-pool rows */}
            {poolRows.map((row, idx) => renderPoolRow(row, POOL_TOP + idx * ROW_H))}

            {/* Separator before network total */}
            <line
              x1={-poolLeft}
              x2={poolInnerW + poolRight}
              y1={POOL_TOP + poolsPlotH + NETWORK_GAP / 2}
              y2={POOL_TOP + poolsPlotH + NETWORK_GAP / 2}
              stroke="currentColor"
              strokeOpacity={0.2}
              strokeDasharray="3 3"
            />

            {/* Network total second */}
            {renderPoolRow(poolSummary.allBlocks, networkY)}
          </g>
        </svg>
      </div>

      {/* Secondary chart: per-epoch trend across the chosen block range (all blocks or pinned pool) */}
      <div className={s.trendSection}>
        <div className={s.trendHead}>
          <h3 className={s.trendTitle}>
            Across epochs ({fmtInt(visibleEpochs.length * EPOCH_BLOCKS)} blocks max · {visibleEpochs.length}{" "}
            {visibleEpochs.length === 1 ? "epoch" : "epochs"})
          </h3>
          {activePinnedPool ? (
            <span className={s.pinnedPill}>
              <span>Pool: {activePinnedPool}</span>
              <button type="button" className={s.clearBtn} onClick={() => setPinnedPool(null)}>
                All blocks
              </button>
            </span>
          ) : (
            <span className={s.trendHint}>Click any pool row above to track it across epochs, or an epoch below.</span>
          )}
        </div>

        <svg width={w} height={trendSvgH} role="img" aria-labelledby={trendDescId} className={s.svg}>
          <desc id={trendDescId}>
            Block share of rolled BIP320 version-bit classes per 2,016-block difficulty epoch for{" "}
            {activePinnedPool ?? "all active-chain blocks"} across epochs {visibleEpochs[0].epoch} to{" "}
            {visibleEpochs[visibleEpochs.length - 1].epoch}. Click any column to switch the per-pool chart above to that
            epoch.
          </desc>

          <g transform={`translate(${trendLeft},${TREND_TOP})`}>
            {/* Horizontal percentage gridlines */}
            {[0, 0.25, 0.5, 1].map((t) => {
              const gy = yTrend(t);
              return (
                <g key={t}>
                  <line
                    x1={0}
                    x2={trendInnerW}
                    y1={gy}
                    y2={gy}
                    stroke="currentColor"
                    strokeOpacity={t === 0 ? 0.28 : 0.12}
                    strokeDasharray={t === 0 || t === 1 ? undefined : "2 3"}
                  />
                  <text
                    x={-6}
                    y={gy}
                    dy="0.35em"
                    textAnchor="end"
                    fontSize={10}
                    fill="currentColor"
                    opacity={0.7}
                    className={s.tabular}
                  >
                    {`${Math.round(t * 100)}%`}
                  </text>
                </g>
              );
            })}

            {/* Epoch columns */}
            {trend.map((pt) => {
              const bx = xTrend(pt.epoch) ?? 0;
              const bw = Math.max(2, xTrend.bandwidth());
              const isSelected = pt.epoch === activeEpoch.epoch;
              const tip = epochBarTooltip(pt, activePinnedPool);

              if (pt.gap) {
                return (
                  <g key={pt.epoch} onClick={() => setPickedEpoch(pt.epoch)} style={{ cursor: "pointer" }}>
                    <rect
                      x={bx}
                      y={0}
                      width={bw}
                      height={TREND_PLOT_H}
                      fill="transparent"
                      stroke={isSelected ? "var(--sw-text)" : "currentColor"}
                      strokeOpacity={isSelected ? 0.9 : 0.14}
                      strokeDasharray={isSelected ? undefined : "2 2"}
                      strokeWidth={isSelected ? 1.5 : 0.75}
                      {...svgTipAttrs(tip)}
                    />
                  </g>
                );
              }

              const denom = pt.blocks > 0 ? pt.blocks : 1;
              let acc = 0;
              const stacks = [...SPECIAL_BIT_CLASSES, "other" as const].map((cls) => {
                const start = acc;
                const end = acc + pt.counts[cls] / denom;
                acc = end;
                const y0 = yTrend(end);
                const y1 = yTrend(start);
                return { cls, y: y0, h: Math.max(0, y1 - y0), count: pt.counts[cls] };
              });

              return (
                <g
                  key={pt.epoch}
                  onClick={() => setPickedEpoch(pt.epoch)}
                  style={{ cursor: "pointer" }}
                  {...svgTipAttrs(tip)}
                >
                  {stacks.map((st) =>
                    st.count > 0 && st.h > 0 ? (
                      <rect
                        key={st.cls}
                        x={bx}
                        y={st.y}
                        width={bw}
                        height={Math.max(0.75, st.h)}
                        fill={CLASS_COLORS[st.cls]}
                        fillOpacity={st.cls === "other" ? OTHER_FILL_OPACITY : 0.9}
                      />
                    ) : null,
                  )}
                  {!pt.complete && (
                    <line
                      x1={bx}
                      x2={bx + bw}
                      y1={0.75}
                      y2={0.75}
                      stroke="currentColor"
                      strokeOpacity={0.55}
                      strokeDasharray="2 2"
                      strokeWidth={1.25}
                    />
                  )}
                  {isSelected && (
                    <rect
                      x={bx - 0.5}
                      y={-0.5}
                      width={bw + 1}
                      height={TREND_PLOT_H + 1}
                      fill="none"
                      stroke="var(--sw-text)"
                      strokeWidth={1.5}
                      pointerEvents="none"
                    />
                  )}
                </g>
              );
            })}

            {/* Bitcoin-time X-axis: difficulty epoch numbers (dates only in hovers) */}
            {tickIndices.map((idx) => {
              const pt = trend[idx];
              const cx = (xTrend(pt.epoch) ?? 0) + xTrend.bandwidth() / 2;
              const anchor = idx === 0 ? "start" : idx === trend.length - 1 ? "end" : "middle";
              const tx = idx === 0 ? xTrend(pt.epoch) ?? 0 : idx === trend.length - 1 ? (xTrend(pt.epoch) ?? 0) + xTrend.bandwidth() : cx;
              return (
                <text
                  key={pt.epoch}
                  x={tx}
                  y={TREND_PLOT_H + 15}
                  textAnchor={anchor}
                  fontSize={10}
                  fill="currentColor"
                  opacity={0.72}
                  className={s.tabular}
                >
                  {`E${pt.epoch}`}
                </text>
              );
            })}
          </g>
        </svg>
      </div>

      {/* Explicit coverage & baseline footer */}
      <div className={`${s.coverage} ${s.tabular}`}>
        <span>
          Epoch {activeEpoch.epoch} (blocks {formatEpochHeights(activeEpoch)}): {fmtInt(activeEpoch.blocks)} of{" "}
          {fmtInt(EPOCH_BLOCKS)} blocks
        </span>
        <span>
          31 exact values: {fmtInt(epochSpecialCount)} ({fmtPct(epochSpecialShare)}) vs{" "}
          {EXPECTED_SPECIAL_PCT.toFixed(2)}% chance
        </span>
        <span>
          Unidentified pool: {fmtInt(poolSummary.unidentifiedBlocks)} (
          {activeEpoch.blocks > 0 ? fmtPct(poolSummary.unidentifiedBlocks / activeEpoch.blocks) : "0%"})
        </span>
        {activeEpoch.missing_version > 0 && (
          <span>Without stored version: {fmtInt(activeEpoch.missing_version)}</span>
        )}
      </div>
    </div>
  );
}
