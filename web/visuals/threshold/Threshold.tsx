"use client";

import React, { useCallback, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, RotateCcw } from "lucide-react";
import type { SettingsOf, VisualProps } from "../framework/types";
import { useProvidersEvidence, useTemplateProviders } from "../framework/data";
import { useElementWidth } from "../framework/useElementWidth";
import { VisualMessage } from "../framework/VisualFrame";
import { svgTipAttrs, tipAttrs } from "@/lib/touchTooltip";
import { usePerfGate } from "@/lib/perfReady";
import {
  SITE_DEFAULT_THRESHOLD_PCT,
  availableEpochs,
  computeThresholdSweep,
  defaultEpochOption,
  formatNodeLabel,
  formatPairPct,
  formatSharePct,
  formatThresholdRange,
  formatUtcDateRange,
  nearestTickAtX,
  pairsAtOrAbove,
  selectableEpochs,
  stepAtThreshold,
  ticksForThreshold,
  type K50Segment,
  type TickGroup,
} from "./selectors";
import type { thresholdSettings } from "./settings";

type Settings = SettingsOf<typeof thresholdSettings>;

const SVG_HEIGHT = 148;
const PAD_X = 12;
const TICK_TOP = 24;
const TICK_BOTTOM = 64;
const BAR_TOP = 78;
const BAR_HEIGHT = 28;
const BAR_BOTTOM = BAR_TOP + BAR_HEIGHT;
const AXIS_Y = 124;
const HANDLE_KNOB_Y = 109;
const HANDLE_LABEL_Y = 142;
const NARROW_WIDTH = 520;

type HoverState =
  | { kind: "zero"; x: number; y: number }
  | { kind: "tick"; index: number; tick: TickGroup; x: number; y: number }
  | { kind: "segment"; segment: K50Segment; x: number; y: number };

const fmtInt = (n: number) => n.toLocaleString("en-US");

export default function Threshold({ settings, instanceKey }: VisualProps<typeof thresholdSettings>) {
  const s = settings as Settings;
  const minSets = Number(s.minSets) || 500;

  const {
    data: providersData,
    loading: providersLoading,
    missing: providersMissing,
    error: providersError,
    retry: retryProviders,
  } = useTemplateProviders();
  const allEpochOptions = useMemo(
    () => (providersData ? availableEpochs(providersData.columns) : []),
    [providersData],
  );
  const epochOptions = useMemo(() => selectableEpochs(allEpochOptions), [allEpochOptions]);
  const defaultOption = useMemo(() => defaultEpochOption(allEpochOptions), [allEpochOptions]);

  const [selectedEpoch, setSelectedEpoch] = useState<number | null>(null);
  const [thresholdPct, setThresholdPct] = useState<number>(SITE_DEFAULT_THRESHOLD_PCT);
  const [hover, setHover] = useState<HoverState | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [sliderFocused, setSliderFocused] = useState(false);

  const draggingRef = useRef(false);
  const svgRef = useRef<SVGSVGElement>(null);
  const { ref, width } = useElementWidth<HTMLDivElement>(760);

  // Derive requestedEpoch strictly from settled /api/template-providers columns so we never
  // fire a 404 ?epoch=last request before providersData loads or on DBs with only a partial epoch.
  const requestedEpoch: number | null =
    selectedEpoch !== null
      ? selectedEpoch
      : !providersLoading && !providersMissing && !providersError
        ? (defaultOption?.epoch ?? null)
        : null;

  const {
    data: evidence,
    loading: evidenceLoading,
    missing: evidenceMissing,
    error: evidenceError,
    retry: retryEvidence,
  } = useProvidersEvidence(requestedEpoch);

  const activeColumn = useMemo(() => {
    if (!evidence) return null;
    return allEpochOptions.find((o) => o.epoch === evidence.epoch)?.column ?? null;
  }, [evidence, allEpochOptions]);

  // Wait for both /api/template-providers and /api/template-providers/evidence to settle
  // so activeColumn's miner-creator and unplaced-pool splits are present before computing k50.
  const combinedError = providersError ?? evidenceError;
  const hasNoEpochs = !providersLoading && providersData !== null && requestedEpoch === null;
  const isMissing = !combinedError && (providersMissing || evidenceMissing || hasNoEpochs);
  const isLoading = !combinedError && !isMissing && (providersLoading || evidenceLoading || !providersData || !evidence);

  const sweep = useMemo(
    () => (!providersLoading && providersData && evidence ? computeThresholdSweep(evidence, activeColumn, minSets) : null),
    [providersLoading, providersData, evidence, activeColumn, minSets],
  );

  const thresholdRatio = thresholdPct / 100;
  const visibleTicks = useMemo(
    () => (sweep ? ticksForThreshold(sweep.nonzeroComparablePairs, sweep.tickGroups, thresholdRatio) : []),
    [sweep, thresholdRatio],
  );

  const handleRetry = useCallback(() => {
    if (providersError) retryProviders();
    if (evidenceError) retryEvidence();
    if (!providersError && !evidenceError) {
      retryProviders();
      retryEvidence();
    }
  }, [providersError, evidenceError, retryProviders, retryEvidence]);

  usePerfGate("threshold", !isLoading);

  const plotW = Math.max(260, width);
  const innerW = Math.max(120, plotW - PAD_X * 2);
  const narrow = plotW < NARROW_WIDTH;

  const xOf = useCallback((share: number) => PAD_X + Math.max(0, Math.min(1, share)) * innerW, [innerW]);

  const pctFromClientX = useCallback(
    (clientX: number): number => {
      const svg = svgRef.current;
      if (!svg) return SITE_DEFAULT_THRESHOLD_PCT;
      const rect = svg.getBoundingClientRect();
      if (rect.width <= PAD_X * 2) return SITE_DEFAULT_THRESHOLD_PCT;
      const svgX = ((clientX - rect.left) / rect.width) * plotW;
      const ratio = (svgX - PAD_X) / innerW;
      return Math.max(0, Math.min(100, Math.round(ratio * 100)));
    },
    [plotW, innerW],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      draggingRef.current = true;
      setIsDragging(true);
      setHover(null);
      e.currentTarget.setPointerCapture?.(e.pointerId);
      setThresholdPct(pctFromClientX(e.clientX));
    },
    [pctFromClientX],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      if (draggingRef.current) {
        setThresholdPct(pctFromClientX(e.clientX));
        return;
      }
      if (!sweep) return;
      const svg = svgRef.current;
      if (!svg) return;
      const rect = svg.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const svgX = ((e.clientX - rect.left) / rect.width) * plotW;
      const svgY = ((e.clientY - rect.top) / rect.height) * SVG_HEIGHT;

      if (svgY >= TICK_TOP - 8 && svgY <= TICK_BOTTOM + 6) {
        const hit = nearestTickAtX(visibleTicks, sweep.zeroComparablePairs, svgX, xOf, 12);
        if (!hit) {
          setHover(null);
        } else if (hit.kind === "zero") {
          setHover({ kind: "zero", x: xOf(0), y: TICK_TOP });
        } else {
          setHover({ kind: "tick", index: hit.index, tick: hit.tick, x: xOf(hit.tick.share), y: TICK_TOP });
        }
        return;
      }

      if (svgY >= BAR_TOP - 4 && svgY <= BAR_BOTTOM + 4) {
        const ratio = Math.max(0, Math.min(1, (svgX - PAD_X) / innerW));
        const seg = sweep.k50Steps.find((st) => {
          const above = st.fromInclusive ? ratio >= st.from : ratio > st.from;
          const below = st.toInclusive ? ratio <= st.to : ratio < st.to;
          return above && below;
        });
        if (seg) {
          setHover({ kind: "segment", segment: seg, x: Math.max(PAD_X, Math.min(plotW - PAD_X, svgX)), y: BAR_TOP });
          return;
        }
      }
      setHover(null);
    },
    [pctFromClientX, sweep, visibleTicks, plotW, xOf, innerW],
  );

  const endDrag = useCallback((e: React.PointerEvent<SVGSVGElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setIsDragging(false);
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, []);

  const handleSliderKeyDown = useCallback((e: React.KeyboardEvent<SVGGElement>) => {
    const step = e.shiftKey ? 5 : 1;
    let next: number | null = null;
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = Math.max(0, thresholdPct - step);
    else if (e.key === "ArrowRight" || e.key === "ArrowUp") next = Math.min(100, thresholdPct + step);
    else if (e.key === "PageDown") next = Math.max(0, thresholdPct - 10);
    else if (e.key === "PageUp") next = Math.min(100, thresholdPct + 10);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = 100;
    else if (e.key === "r" || e.key === "R") next = SITE_DEFAULT_THRESHOLD_PCT;
    if (next !== null) {
      setThresholdPct(next);
      e.preventDefault();
    }
  }, [thresholdPct]);

  // Always mount the measured container so useElementWidth binds on first render.
  if (isLoading) {
    return (
      <div ref={ref} className="w-full">
        <VisualMessage>Loading epoch template-sharing evidence…</VisualMessage>
      </div>
    );
  }

  if (combinedError) {
    return (
      <div ref={ref} className="w-full">
        <VisualMessage>
          <div className="flex flex-col items-center gap-2 text-center" role="alert">
            <span>{combinedError}</span>
            <button
              type="button"
              onClick={handleRetry}
              className="border border-sw-line-2 px-2.5 py-1 text-xs text-foreground hover:bg-muted"
            >
              Retry
            </button>
          </div>
        </VisualMessage>
      </div>
    );
  }

  if (!sweep || isMissing || sweep.blocks === 0) {
    return (
      <div ref={ref} className="w-full">
        <VisualMessage>
          No counted difficulty epoch evidence is available yet. Heights are counted once their 2-hour receive window closes.
        </VisualMessage>
      </div>
    );
  }

  const currentStep = stepAtThreshold(sweep.steps, thresholdRatio);
  const activePairsCount = pairsAtOrAbove(sweep, thresholdRatio);
  const utcRange = formatUtcDateRange(sweep.firstBlockMs, sweep.lastBlockMs);

  const activeEpochIdx = epochOptions.findIndex((o) => o.epoch === sweep.epoch);
  // epochOptions is newest first: index + 1 is older, index - 1 is newer
  const olderEpoch = activeEpochIdx >= 0 && activeEpochIdx + 1 < epochOptions.length ? epochOptions[activeEpochIdx + 1] : null;
  const newerEpoch = activeEpochIdx > 0 ? epochOptions[activeEpochIdx - 1] : null;

  const plateauLabel = formatThresholdRange(sweep.plateau50);
  const siteX = xOf(sweep.siteShareMin);
  const handleX = xOf(thresholdRatio);
  const handleAtDefault = thresholdPct === SITE_DEFAULT_THRESHOLD_PCT;

  const coverageTip = [
    `Epoch ${sweep.epoch}: blocks ${fmtInt(sweep.firstHeight)}–${fmtInt(sweep.lastHeight)} (${fmtInt(sweep.blocks)} blocks, ${fmtInt(sweep.heightsCounted)} of 2,016 heights counted).`,
    utcRange ? `Block header dates: ${utcRange}.` : null,
    `Placed producer blocks: ${fmtInt(sweep.coverage.placedProducerBlocks)}. Miner-built: ${fmtInt(sweep.coverage.minerBuilt)}.`,
    `Unplaced blocks: ${fmtInt(sweep.coverage.unplacedTotal)} (not on our feeds: ${fmtInt(sweep.coverage.notOnOurFeeds)}, unidentified: ${fmtInt(sweep.coverage.unidentified)}${sweep.coverage.severalProviders > 0 ? `, several providers: ${fmtInt(sweep.coverage.severalProviders)}` : ""}).`,
    sweep.coverage.provenBlocks !== null && sweep.coverage.totalBlocks > 0
      ? `Exact transaction-set match proven: ${fmtInt(sweep.coverage.provenBlocks)} (${((sweep.coverage.provenBlocks / sweep.coverage.totalBlocks) * 100).toFixed(1)}%).`
      : null,
    sweep.coverage.siteK50Lo !== null &&
    sweep.coverage.siteK50Hi !== null &&
    sweep.coverage.siteK50Lo !== sweep.coverage.siteK50Hi
      ? `Site 80% error band (>50%): ${sweep.coverage.siteK50Lo}–${sweep.coverage.siteK50Hi} modelled operators (accounting for unplaced blocks and partially sharing pairs).`
      : null,
    sweep.usedUnitFallback
      ? `Note: this epoch was not present in the template-providers column list, so miner-built and not-on-our-feeds blocks were counted as 1-block units.`
      : null,
    `Modelled grouping: identical transaction sets across feeds, never shared ownership or operator identity.`,
  ]
    .filter(Boolean)
    .join("\n");

  const filterTip = [
    `Pair filter: both (feed, pool paid) nodes must have at least ${fmtInt(sweep.minSets)} distinct non-empty transaction sets in this epoch.`,
    `Included: ${fmtInt(sweep.comparableNodes)} of ${fmtInt(sweep.totalNodes)} nodes (${fmtInt(sweep.totalComparablePairs)} comparable pairs: ${fmtInt(sweep.nonzeroComparablePairs.length)} sharing ≥1 set, ${fmtInt(sweep.zeroComparablePairs)} sharing 0).`,
    sweep.excludedLowSetNodes > 0 || sweep.excludedLowSetNonzeroPairs > 0
      ? `Excluded below ${fmtInt(sweep.minSets)} sets: ${fmtInt(sweep.excludedLowSetNodes)} ${sweep.excludedLowSetNodes === 1 ? "node" : "nodes"} and ${fmtInt(sweep.excludedLowSetNonzeroPairs)} nonzero ${sweep.excludedLowSetNonzeroPairs === 1 ? "pair" : "pairs"}.`
      : `No nodes or pairs excluded by this minimum.`,
    `The site groups template providers at ${Math.round(sweep.siteShareMin * 100)}% with ≥ ${sweep.siteSetsMin} sets. Open Settings to switch to ≥ ${sweep.siteSetsMin} sets.`,
  ].join("\n");

  const sliderAriaText =
    currentStep?.k50 !== null && currentStep?.k50 !== undefined
      ? `${thresholdPct}% identical work: ${currentStep.k50} modelled ${currentStep.k50 === 1 ? "operator" : "operators"} hold over half of blocks, ${currentStep.k33 ?? "–"} hold over one third`
      : `${thresholdPct}% identical work`;

  const tooltipLeft = hover ? Math.max(8, Math.min(hover.x - 120, plotW - 268)) : 0;

  return (
    <div ref={ref} className="w-full space-y-3 text-xs">
      {/* Controls row: epoch picker (Bitcoin time) + filter indicator + reset */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
          <label htmlFor={`${instanceKey}-epoch`} className="text-sw-muted">
            Epoch
          </label>
          <div className="inline-flex min-w-0 max-w-full items-center">
            <button
              type="button"
              onClick={() => olderEpoch && setSelectedEpoch(olderEpoch.epoch)}
              disabled={!olderEpoch}
              title={olderEpoch ? `Older epoch (${olderEpoch.label})` : "Oldest available epoch"}
              aria-label="Older epoch"
              className="shrink-0 border border-sw-line-2 bg-sw-card px-1.5 py-1 text-sw-text hover:bg-sw-raise disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <select
              id={`${instanceKey}-epoch`}
              value={sweep.epoch}
              onChange={(e) => setSelectedEpoch(Number(e.target.value))}
              className="min-w-0 max-w-full flex-1 border-y border-sw-line-2 bg-sw-card px-1.5 py-1 text-xs text-sw-text tabular-nums sm:px-2 focus-visible:outline focus-visible:outline-1 focus-visible:outline-sw-text"
              {...tipAttrs(utcRange ? `Blocks ${fmtInt(sweep.firstHeight)}–${fmtInt(sweep.lastHeight)} (${utcRange})` : undefined)}
            >
              {epochOptions.length > 0 ? (
                epochOptions.map((opt) => (
                  <option key={opt.epoch} value={opt.epoch}>
                    {opt.label}
                  </option>
                ))
              ) : (
                <option value={sweep.epoch}>
                  {fmtInt(sweep.firstHeight)}–{fmtInt(sweep.lastHeight)} (epoch {sweep.epoch})
                </option>
              )}
            </select>
            <button
              type="button"
              onClick={() => newerEpoch && setSelectedEpoch(newerEpoch.epoch)}
              disabled={!newerEpoch}
              title={newerEpoch ? `Newer epoch (${newerEpoch.label})` : "Newest available epoch"}
              aria-label="Newer epoch"
              className="shrink-0 border border-sw-line-2 bg-sw-card px-1.5 py-1 text-sw-text hover:bg-sw-raise disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
          {!sweep.complete && (
            <span
              className="border border-sw-line-2 bg-sw-warn-bg px-1.5 py-0.5 text-[11px] text-sw-warn tabular-nums"
              {...tipAttrs(`Provisional epoch: ${fmtInt(sweep.blocks)} blocks and ${fmtInt(sweep.heightsCounted)} of 2,016 heights counted so far.`)}
            >
              provisional
            </span>
          )}
        </div>

        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <span
            className="text-[11px] text-sw-muted tabular-nums"
            {...tipAttrs(filterTip, { focusable: true })}
          >
            <span className="sw-tip-span">
              ≥{fmtInt(sweep.minSets)} sets/node ({fmtInt(sweep.totalComparablePairs)} pairs
              {sweep.excludedLowSetNonzeroPairs > 0 ? `, ${fmtInt(sweep.excludedLowSetNonzeroPairs)} low-set excluded` : ""})
            </span>
          </span>
          {!handleAtDefault && (
            <button
              type="button"
              onClick={() => setThresholdPct(SITE_DEFAULT_THRESHOLD_PCT)}
              className="inline-flex items-center gap-1 border border-sw-line-2 bg-sw-card px-2 py-1 text-xs text-sw-text hover:bg-sw-raise"
            >
              <RotateCcw className="h-3 w-3" aria-hidden="true" />
              Reset to 80%
            </button>
          )}
        </div>
      </div>

      {/* Empty comparable-pairs notice when minSets filters out every pair */}
      {sweep.totalComparablePairs === 0 && (
        <div className="border border-sw-line-2 bg-sw-card-2 px-3 py-2 text-sw-muted">
          No pairs have at least {fmtInt(sweep.minSets)} distinct non-empty transaction sets per node in epoch {sweep.epoch}
          {sweep.excludedLowSetNonzeroPairs > 0
            ? ` (${fmtInt(sweep.excludedLowSetNonzeroPairs)} nonzero pairs below ${fmtInt(sweep.minSets)} sets — open Settings to lower the minimum to ≥ ${sweep.siteSetsMin} sets).`
            : "."}
        </div>
      )}

      {/* Main interactive chart: top tick strip + bottom step bar + draggable threshold line */}
      <div className="relative select-none">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${plotW} ${SVG_HEIGHT}`}
          width="100%"
          height={SVG_HEIGHT}
          role="group"
          aria-label={`Identical transaction-set sharing between ${fmtInt(sweep.totalComparablePairs)} comparable feed pairs in epoch ${sweep.epoch}, and the modelled operator count for over half of blocks across thresholds from 0% to 100%`}
          className={`block w-full overflow-visible ${isDragging ? "cursor-grabbing" : "cursor-ew-resize"}`}
          style={{ touchAction: "none" }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onPointerLeave={() => {
            if (!draggingRef.current) setHover(null);
          }}
        >
          <desc>
            Each vertical tick in the top strip represents one or more comparable feed pairs positioned by the share of
            identical transaction sets (0% to 100%). Ticks at or right of the draggable threshold line (default 80%) are
            joined into one template provider. The bottom step bar shows how many modelled operators hold strictly more
            than 50% of blocks across every threshold from 0% to 100%.
          </desc>

          {/* Top summary captions */}
          <text x={PAD_X} y={13} fill="var(--sw-muted)" fontSize={11} textAnchor="start">
            {narrow
              ? `${fmtInt(sweep.almostNothingCount)} share <3%`
              : `${fmtInt(sweep.almostNothingCount)} pairs share almost nothing (<3%)`}
          </text>
          <text x={plotW - PAD_X} y={13} fill="var(--sw-muted)" fontSize={11} textAnchor="end">
            {narrow
              ? `${fmtInt(sweep.almostEverythingCount)} share ≥80%`
              : `${fmtInt(sweep.almostEverythingCount)} share almost everything (≥80%)`}
          </text>

          {/* Subtle tick strip baseline */}
          <line
            x1={PAD_X}
            x2={plotW - PAD_X}
            y1={TICK_BOTTOM}
            y2={TICK_BOTTOM}
            stroke="var(--sw-line)"
            strokeWidth={1}
          />

          {/* Subtle 80% site-default reference line when slider is moved */}
          {!handleAtDefault && (
            <g aria-hidden="true">
              <line
                x1={siteX}
                x2={siteX}
                y1={TICK_TOP - 4}
                y2={BAR_BOTTOM + 4}
                stroke="var(--sw-muted)"
                strokeWidth={1}
                strokeDasharray="3 3"
                strokeOpacity={0.7}
              />
              {Math.abs(siteX - handleX) > 34 && (
                <text
                  x={siteX}
                  y={HANDLE_LABEL_Y}
                  fill="var(--sw-muted)"
                  fontSize={10}
                  textAnchor="middle"
                >
                  80%
                </text>
              )}
            </g>
          )}

          {/* Nonzero pair ticks */}
          {visibleTicks.map((tg, idx) => {
            const x = xOf(tg.share);
            const active = tg.minShare >= thresholdRatio;
            const isHovered = hover?.kind === "tick" && hover.index === idx;
            return (
              <line
                key={idx}
                x1={x}
                x2={x}
                y1={isHovered ? TICK_TOP - 3 : TICK_TOP}
                y2={TICK_BOTTOM}
                stroke={active ? "var(--sw-info)" : "var(--sw-text)"}
                strokeOpacity={isHovered ? 1 : active ? 0.8 : 0.28}
                strokeWidth={isHovered ? 2.5 : tg.count > 1 ? 2 : 1.5}
              />
            );
          })}

          {/* Bold zero-share tick on the left */}
          {sweep.zeroComparablePairs > 0 && (
            <line
              x1={xOf(0)}
              x2={xOf(0)}
              y1={hover?.kind === "zero" ? TICK_TOP - 6 : TICK_TOP - 4}
              y2={TICK_BOTTOM}
              stroke={thresholdPct === 0 ? "var(--sw-info)" : "var(--sw-text)"}
              strokeOpacity={hover?.kind === "zero" ? 1 : 0.9}
              strokeWidth={hover?.kind === "zero" ? 4 : 3}
            />
          )}

          {/* Bottom step bar: contiguous k50 segments across 0–100% */}
          {sweep.k50Steps.map((seg, idx) => {
            const a = xOf(seg.from);
            const b = xOf(seg.to);
            const rawW = b - a;
            // Point segment at t = 0 has width 0; only draw intervals with positive span
            if (rawW <= 0.01 && sweep.k50Steps.length > 1) return null;
            const drawW = Math.max(2, rawW - (idx < sweep.k50Steps.length - 1 ? 2 : 0));
            const lit =
              (seg.fromInclusive ? thresholdRatio >= seg.from : thresholdRatio > seg.from) &&
              (seg.toInclusive ? thresholdRatio <= seg.to : thresholdRatio < seg.to);
            const k = seg.k50;
            const label =
              k === null
                ? ""
                : drawW > 170
                  ? `${k} ${k === 1 ? "operator holds" : "operators hold"} >50%`
                  : drawW > 56
                    ? `${k} ${k === 1 ? "op" : "ops"}`
                    : drawW > 18
                      ? String(k)
                      : "";
            const segTip = [
              `Threshold ${formatThresholdRange(seg)}`,
              k !== null ? `>50% of blocks: ${k} modelled ${k === 1 ? "operator" : "operators"}` : "No block count",
              seg.k33Min !== null
                ? `>1/3 of blocks: ${seg.k33Min === seg.k33Max ? seg.k33Min : `${seg.k33Min}–${seg.k33Max}`}`
                : null,
              `Total operator units: ${seg.operatorsMin === seg.operatorsMax ? seg.operatorsMin : `${seg.operatorsMin}–${seg.operatorsMax}`}`,
            ]
              .filter(Boolean)
              .join("\n");

            return (
              <g key={`${seg.from}-${seg.to}-${idx}`} {...svgTipAttrs(segTip)}>
                <rect
                  x={a}
                  y={BAR_TOP}
                  width={drawW}
                  height={BAR_HEIGHT}
                  fill={lit ? "var(--sw-info)" : "var(--sw-raise)"}
                  stroke={lit ? "var(--sw-info)" : "var(--sw-line-2)"}
                  strokeWidth={1}
                />
                {label && (
                  <text
                    x={a + 7}
                    y={BAR_TOP + 18}
                    fill={lit ? "#ffffff" : "var(--sw-muted)"}
                    fontSize={11}
                    fontWeight={lit ? 600 : 400}
                    style={{ pointerEvents: "none" }}
                  >
                    {label}
                  </text>
                )}
              </g>
            );
          })}

          {/* X-axis percentage labels */}
          {(narrow ? [0, 50, 100] : [0, 25, 50, 75, 100]).map((pct) => (
            <text
              key={pct}
              x={xOf(pct / 100)}
              y={AXIS_Y}
              fill="var(--sw-muted)"
              fontSize={10.5}
              textAnchor={pct === 0 ? "start" : pct === 100 ? "end" : "middle"}
            >
              {pct === 0
                ? narrow
                  ? "0%"
                  : "0% · never same work"
                : pct === 100
                  ? narrow
                    ? "100%"
                    : "100% · always"
                  : `${pct}%`}
            </text>
          ))}

          {/* Draggable + keyboard-accessible threshold slider handle */}
          <g
            tabIndex={0}
            role="slider"
            aria-label="Identical-work threshold"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={thresholdPct}
            aria-valuetext={sliderAriaText}
            onKeyDown={handleSliderKeyDown}
            onFocus={() => setSliderFocused(true)}
            onBlur={() => setSliderFocused(false)}
            className="focus-visible:outline-none"
            style={{ cursor: isDragging ? "grabbing" : "ew-resize" }}
          >
            <rect x={handleX - 16} y={TICK_TOP - 8} width={32} height={HANDLE_KNOB_Y - TICK_TOP + 20} fill="transparent" />
            <line
              x1={handleX}
              x2={handleX}
              y1={TICK_TOP - 6}
              y2={HANDLE_KNOB_Y}
              stroke="var(--sw-text)"
              strokeWidth={2}
            />
            {sliderFocused && (
              <circle
                cx={handleX}
                cy={HANDLE_KNOB_Y}
                r={9.5}
                fill="none"
                stroke="var(--sw-info)"
                strokeWidth={2}
              />
            )}
            <circle
              cx={handleX}
              cy={HANDLE_KNOB_Y}
              r={5.5}
              fill="var(--sw-text)"
              stroke="var(--sw-card)"
              strokeWidth={1.5}
            />
            <text
              x={Math.max(PAD_X + 16, Math.min(plotW - PAD_X - 16, handleX))}
              y={HANDLE_LABEL_Y}
              fill="var(--sw-text)"
              fontSize={11.5}
              fontWeight={600}
              textAnchor="middle"
            >
              {thresholdPct}%
            </text>
          </g>
        </svg>

        {/* Pointer hover tooltip for ticks & segments */}
        {hover && !isDragging && (
          <div
            role="tooltip"
            className="pointer-events-none absolute z-20 w-64 max-w-[calc(100%-16px)] border border-sw-line-2 bg-sw-raise px-2.5 py-2 text-[11.5px] leading-snug text-sw-text shadow-md"
            style={{
              left: tooltipLeft,
              top: hover.kind === "segment" ? BAR_TOP - 76 : TICK_BOTTOM + 6,
            }}
          >
            {hover.kind === "zero" && (
              <div className="space-y-1">
                <div className="font-semibold tabular-nums">
                  0% identical work · {fmtInt(sweep.zeroComparablePairs)}{" "}
                  {sweep.zeroComparablePairs === 1 ? "pair" : "pairs"}
                </div>
                <div className="text-sw-muted">
                  Comparable pairs (≥{fmtInt(sweep.minSets)} sets each) that never shared a non-empty transaction set in
                  epoch {sweep.epoch}.
                </div>
                <div className="text-sw-muted">
                  {thresholdPct === 0 ? "Joined at the 0% line." : `Separate at the ${thresholdPct}% line.`}
                </div>
              </div>
            )}

            {hover.kind === "tick" && (
              <div className="space-y-1">
                <div className="font-semibold tabular-nums">
                  {hover.tick.minShare === hover.tick.maxShare
                    ? formatPairPct(hover.tick.samplePairs[0].displayPct)
                    : `${formatSharePct(hover.tick.minShare)}–${formatSharePct(hover.tick.maxShare)}`}
                  {" identical work"}
                  {hover.tick.count > 1 ? ` · ${fmtInt(hover.tick.count)} pairs` : ""}
                </div>
                <ul className="space-y-0.5 tabular-nums">
                  {hover.tick.samplePairs.map((p) => (
                    <li key={`${p.a}-${p.b}`} className="truncate">
                      <span>
                        {formatNodeLabel(p.feedA, p.poolA)} ↔ {formatNodeLabel(p.feedB, p.poolB)}
                      </span>
                      <span className="ml-1 text-sw-muted">
                        ({formatPairPct(p.displayPct)}, {fmtInt(p.shared)}/{fmtInt(p.minSets)})
                      </span>
                    </li>
                  ))}
                </ul>
                {hover.tick.count > hover.tick.samplePairs.length && (
                  <div className="text-sw-muted">
                    +{fmtInt(hover.tick.count - hover.tick.samplePairs.length)} more pairs at this share
                  </div>
                )}
                <div className="border-t border-sw-line pt-1 text-sw-muted">
                  {hover.tick.minShare >= thresholdRatio
                    ? `Joined at ${thresholdPct}% line (modelled shared work, not ownership).`
                    : `Separate at ${thresholdPct}% line.`}
                </div>
              </div>
            )}

            {hover.kind === "segment" && (
              <div className="space-y-1 tabular-nums">
                <div className="font-semibold">
                  Threshold {formatThresholdRange(hover.segment)}
                </div>
                <div>
                  &gt;50% of blocks:{" "}
                  <span className="font-semibold">
                    {hover.segment.k50 !== null
                      ? `${hover.segment.k50} modelled ${hover.segment.k50 === 1 ? "operator" : "operators"}`
                      : "–"}
                  </span>
                </div>
                {hover.segment.k33Min !== null && (
                  <div className="text-sw-muted">
                    &gt;1/3 of blocks:{" "}
                    {hover.segment.k33Min === hover.segment.k33Max
                      ? hover.segment.k33Min
                      : `${hover.segment.k33Min}–${hover.segment.k33Max}`}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Live readouts */}
      <div
        aria-live="polite"
        className="grid grid-cols-2 gap-3 border-t border-sw-line pt-3 sm:grid-cols-4 tabular-nums"
      >
        <div>
          <div className="text-[11px] text-sw-muted">Threshold</div>
          <div className="text-lg font-semibold text-sw-text">{thresholdPct}%</div>
          <div className="text-[11px] text-sw-muted">
            {handleAtDefault ? "site default (80%)" : "site default is 80%"}
          </div>
        </div>

        <div>
          <div className="text-[11px] text-sw-muted">Modelled operators for &gt;50%</div>
          <div className="text-lg font-semibold text-sw-text">
            {currentStep?.k50 ?? "–"}
          </div>
          <div className="text-[11px] text-sw-muted">
            &gt;1/3: {currentStep?.k33 ?? "–"}
            {currentStep ? ` · ${fmtInt(currentStep.operators)} units` : ""}
            {handleAtDefault && sweep.at80.matchesSite === false && sweep.at80.siteK50 !== null
              ? ` (site ≥${sweep.siteSetsMin}: ${sweep.at80.siteK50})`
              : ""}
          </div>
        </div>

        <div>
          <div className="text-[11px] text-sw-muted">Pairs at or above line</div>
          <div className="text-lg font-semibold text-sw-text">{fmtInt(activePairsCount)}</div>
          <div className="text-[11px] text-sw-muted" {...tipAttrs(filterTip)}>
            of {fmtInt(sweep.totalComparablePairs)} comparable (≥{fmtInt(sweep.minSets)} sets)
          </div>
        </div>

        <div>
          <div className="text-[11px] text-sw-muted">
            80% plateau{sweep.at80.k50 !== null ? ` (k50 = ${sweep.at80.k50})` : ""}
          </div>
          <div className="text-lg font-semibold text-sw-text">{plateauLabel}</div>
          <div className="text-[11px] text-sw-muted">
            epoch {sweep.epoch} only
            {sweep.coverage.unplacedTotal > 0
              ? ` · ${fmtInt(sweep.coverage.unplacedTotal)} unplaced`
              : " · 0 unplaced"}
          </div>
        </div>
      </div>

      {/* Coverage & methodology caveat footer */}
      <p className="text-[11.5px] text-sw-muted tabular-nums" {...tipAttrs(coverageTip, { focusable: true })}>
        <span className="sw-tip-span">
          Blocks {fmtInt(sweep.firstHeight)}–{fmtInt(sweep.lastHeight)} ({fmtInt(sweep.blocks)} blocks):{" "}
          {fmtInt(sweep.coverage.placedProducerBlocks)} placed on template providers,{" "}
          {fmtInt(sweep.coverage.minerBuilt)} miner-built, {fmtInt(sweep.coverage.unplacedTotal)} unplaced
          {sweep.coverage.provenBlocks !== null && sweep.coverage.totalBlocks > 0
            ? `, ${((sweep.coverage.provenBlocks / sweep.coverage.totalBlocks) * 100).toFixed(1)}% exact-match proven`
            : ""}
          .
        </span>{" "}
        The plateau is specific to this epoch&apos;s block distribution and collection coverage; identical transaction
        sets show shared work, not ownership.
        {sweep.usedUnitFallback
          ? " Epoch column splits were unavailable, so miner-built and not-on-our-feeds blocks were counted as 1-block units."
          : ""}
      </p>
    </div>
  );
}
