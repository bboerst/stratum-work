"use client";

import React, { useMemo, useState } from "react";
import type { VisualProps } from "../framework/types";
import { useTemplateProviders } from "../framework/data";
import { useElementWidth } from "../framework/useElementWidth";
import { VisualMessage } from "../framework/VisualFrame";
import { countText, rangeReason } from "@/lib/cooperate";
import { poolColour, poolFill } from "@/lib/poolPalette";
import { pct, plural } from "@/lib/providersPage";
import { InfoTip } from "@/components/TouchTooltip";
import { svgTipAttrs, tipAttrs } from "@/lib/touchTooltip";
import { usePerfGate } from "@/lib/perfReady";
import {
  CONFIRMATIONS_CAP,
  contrastTextOnHex,
  defaultCooperateEpoch,
  defaultSelectedIds,
  evaluateCoalition,
  formatConfirmations,
  operatorTooltip,
  selectEpochs,
  type CooperateEpoch,
} from "./selectors";
import type { cooperateSettings } from "./settings";
import s from "./Cooperate.module.css";

const BAR_Y = 20;
const BAR_H = 28;
const SVG_H = 60;
const NARROW_W = 440;

const fmtInt = (n: number) => n.toLocaleString("en-US");

const ASSUMPTION_TIP =
  "Bitcoin whitepaper (Section 11) Poisson catch-up probability for < 0.1% attacker success (99.9% safety). " +
  "Assumes the chosen template-building operators also direct the hashrate of the blocks credited to them, and that " +
  "their epoch block share equals their hashrate share. Miners pointing at a pool or proxy could switch if an attack occurred.";

function coverageBreakdownTip(epoch: CooperateEpoch): string {
  const c = epoch.coverage;
  const parts: string[] = [
    `${plural(c.placedOperatorBlocks, "block")} (${pct(c.placedOperatorBlocks, c.totalBlocks)}) placed under ${plural(epoch.operators.length, "operator")}`,
  ];
  if (c.minerBuiltBlocks > 0) {
    const via = c.minerVia.length ? ` (via ${c.minerVia.slice(0, 4).map(([p]) => p).join(", ")})` : "";
    parts.push(`${plural(c.minerBuiltBlocks, "block")} (${pct(c.minerBuiltBlocks, c.totalBlocks)}) miner-built${via}`);
  }
  if (c.notOnFeedsBlocks > 0) {
    const via = c.notOnFeedsVia.length
      ? `: ${c.notOnFeedsVia.slice(0, 5).map(([p, n]) => `${p} ${fmtInt(n)}`).join(", ")}${c.notOnFeedsVia.length > 5 ? ", …" : ""}`
      : "";
    parts.push(`${plural(c.notOnFeedsBlocks, "block")} (${pct(c.notOnFeedsBlocks, c.totalBlocks)}) not on our feeds${via}`);
  }
  if (c.severalProvidersBlocks > 0) {
    parts.push(`${plural(c.severalProvidersBlocks, "block")} (${pct(c.severalProvidersBlocks, c.totalBlocks)}) matched several providers`);
  }
  if (c.unidentifiedBlocks > 0) {
    parts.push(`${plural(c.unidentifiedBlocks, "block")} (${pct(c.unidentifiedBlocks, c.totalBlocks)}) unidentified`);
  }
  if (c.otherUnplacedBlocks > 0) {
    parts.push(`${plural(c.otherUnplacedBlocks, "block")} (${pct(c.otherUnplacedBlocks, c.totalBlocks)}) other unplaced`);
  }
  if (c.provenBlocks !== null) {
    const provParts = [
      `${plural(c.provenBlocks, "block")} (${pct(c.provenBlocks, c.totalBlocks)}) exact-match proven`,
    ];
    if (c.tiebreakBlocks && c.tiebreakBlocks > 0) {
      provParts.push(`${plural(c.tiebreakBlocks, "block")} multi-match tiebreak`);
    }
    if (c.byNameBlocks && c.byNameBlocks > 0) {
      provParts.push(`${plural(c.byNameBlocks, "block")} pool-name fallback`);
    }
    parts.push(`Credit basis: ${provParts.join(", ")}.`);
  }
  return parts.join("\n");
}

function unplacedBarTip(epoch: CooperateEpoch): string {
  const c = epoch.coverage;
  const parts: string[] = [];
  if (c.notOnFeedsBlocks > 0) parts.push(`${plural(c.notOnFeedsBlocks, "block")} not on our feeds`);
  if (c.severalProvidersBlocks > 0) parts.push(`${plural(c.severalProvidersBlocks, "block")} matching several providers`);
  if (c.unidentifiedBlocks > 0) parts.push(`${plural(c.unidentifiedBlocks, "block")} unidentified`);
  if (c.otherUnplacedBlocks > 0) parts.push(`${plural(c.otherUnplacedBlocks, "block")} other unplaced`);
  return `Unplaced: ${plural(c.unplacedBlocks, "block")} (${pct(c.unplacedBlocks, c.totalBlocks)} of epoch)\n${parts.join(" · ")}\nCould not be placed under a collected template provider.`;
}

function minerBarTip(epoch: CooperateEpoch): string {
  const c = epoch.coverage;
  const via = c.minerVia.length ? `\nMined through: ${c.minerVia.slice(0, 6).map(([p, n]) => `${p} (${fmtInt(n)})`).join(", ")}` : "";
  return `Miner-built templates: ${plural(c.minerBuiltBlocks, "block")} (${pct(c.minerBuiltBlocks, c.totalBlocks)} of epoch)${via}\nTransactions chosen by individual miners rather than a pool provider.`;
}

export default function Cooperate({ instanceKey }: VisualProps<typeof cooperateSettings>) {
  const { data, missing, error } = useTemplateProviders();
  const { ref, width } = useElementWidth<HTMLDivElement>(720);
  const [pickedEpochFirst, setPickedEpochFirst] = useState<number | null>(null);
  const [selectionOverride, setSelectionOverride] = useState<{ epochFirst: number; ids: string[] } | null>(null);

  const epochs = useMemo(() => (data ? selectEpochs(data) : []), [data]);
  const newestFirstEpochs = useMemo(() => [...epochs].reverse(), [epochs]);

  const activeEpoch = useMemo(() => {
    if (epochs.length === 0) return null;
    if (pickedEpochFirst !== null) {
      const found = epochs.find((ep) => ep.first === pickedEpochFirst);
      if (found) return found;
    }
    return defaultCooperateEpoch(epochs);
  }, [epochs, pickedEpochFirst]);

  const settled = !!data || missing || error !== null;
  usePerfGate("cooperate", settled);

  const defaultIds = useMemo(
    () => (activeEpoch ? defaultSelectedIds(activeEpoch.operators) : []),
    [activeEpoch],
  );

  const selectedIds = useMemo(() => {
    if (!activeEpoch) return new Set<string>();
    if (selectionOverride && selectionOverride.epochFirst === activeEpoch.first) {
      const valid = new Set(activeEpoch.operators.map((o) => o.id));
      return new Set(selectionOverride.ids.filter((id) => valid.has(id)));
    }
    return new Set(defaultIds);
  }, [activeEpoch, selectionOverride, defaultIds]);

  const evaluation = useMemo(
    () => (activeEpoch ? evaluateCoalition(activeEpoch, selectedIds) : null),
    [activeEpoch, selectedIds],
  );

  // Always keep the measured container mounted so useElementWidth binds on first render.
  if (error && !data) {
    return (
      <div ref={ref} className={s.root}>
        <VisualMessage>
          <span role="alert">{error}</span>
        </VisualMessage>
      </div>
    );
  }
  if (!data && !missing) {
    return (
      <div ref={ref} className={s.root}>
        <VisualMessage>Loading template providers…</VisualMessage>
      </div>
    );
  }
  if (missing || !activeEpoch || !evaluation) {
    return (
      <div ref={ref} className={s.root}>
        <VisualMessage>No difficulty epoch with counted transaction sets is available yet.</VisualMessage>
      </div>
    );
  }

  const epochIdx = epochs.indexOf(activeEpoch);
  const prevEpoch = epochIdx > 0 ? epochs[epochIdx - 1] : null;
  const nextEpoch = epochIdx >= 0 && epochIdx < epochs.length - 1 ? epochs[epochIdx + 1] : null;

  const isDefaultSelection =
    selectedIds.size === defaultIds.length && defaultIds.every((id) => selectedIds.has(id));

  const toggleOperator = (id: string) => {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectionOverride({ epochFirst: activeEpoch.first, ids: [...next] });
  };

  const resetSelection = () => setSelectionOverride(null);
  const clearSelection = () => setSelectionOverride({ epochFirst: activeEpoch.first, ids: [] });

  const selectEpoch = (first: number) => {
    setPickedEpochFirst(first);
    setSelectionOverride(null);
  };

  const w = Math.max(240, width);
  const narrow = w < NARROW_W;
  const tot = activeEpoch.blocks;
  const xOf = (blocks: number) => (tot > 0 ? (blocks / tot) * w : 0);

  // Build non-overlapping segments for chosen operators (left to right), plus miner-built and unplaced on the right end.
  const chosenSegments: {
    op: (typeof evaluation.chosenOperators)[number];
    x: number;
    segW: number;
    baseColor: string;
    fill: string;
    showLabel: boolean;
  }[] = [];
  let cursorBlocks = 0;
  for (const op of evaluation.chosenOperators) {
    const segX = xOf(cursorBlocks);
    const rawW = xOf(op.blocks);
    const segW = Math.max(2, rawW - 1.5);
    const baseColor = poolColour(op.leadPool);
    chosenSegments.push({
      op,
      x: segX,
      segW,
      baseColor,
      fill: poolFill(baseColor),
      showLabel: segW > op.name.length * 7.6 + 14,
    });
    cursorBlocks += op.blocks;
  }

  const unplacedW = xOf(activeEpoch.coverage.unplacedBlocks);
  const minerW = xOf(activeEpoch.coverage.minerBuiltBlocks);
  const unplacedX = Math.max(0, w - unplacedW);
  const minerX = Math.max(0, unplacedX - minerW);

  const thirdX = Math.round((w / 3)) + 0.5;
  const halfX = Math.round((w / 2)) + 0.5;
  const hatchId = `${instanceKey}-unplaced-hatch`;
  const descId = `${instanceKey}-desc`;

  const shareDisplay = `${(evaluation.chosenShare * 100).toFixed(1)}%`;
  const confDisplay = formatConfirmations(evaluation.confirmations);
  const confSub =
    evaluation.confirmations.kind === "never"
      ? "is a payment final if they attack"
      : evaluation.confirmations.kind === "exact" && evaluation.confirmations.z === 0
        ? "confirmations needed (no operators selected)"
        : "confirmations for 99.9% safety if they attack";
  const confTip =
    evaluation.confirmations.kind === "capped"
      ? `Exceeds ${fmtInt(CONFIRMATIONS_CAP)} confirmations (over 69 days of blocks) at ${(evaluation.chosenShare * 100).toFixed(2)}% block share.\n${ASSUMPTION_TIP}`
      : ASSUMPTION_TIP;

  const gapValue = evaluation.pastHalf
    ? "past half"
    : evaluation.exactlyAtHalf
      ? "at half"
      : fmtInt(evaluation.blocksShortOfHalf);
  const gapSub = evaluation.pastHalf
    ? `by ${plural(evaluation.pastHalfBy, "block")}`
    : evaluation.exactlyAtHalf
      ? "1 block short of >½"
      : `${evaluation.blocksShortOfHalf === 1 ? "block" : "blocks"} short of half${evaluation.pastOneThird ? " · past one third" : ""}`;

  const k50Text = countText(activeEpoch.summary.k50);
  const k33Text = countText(activeEpoch.summary.k33);
  const k50Tip = rangeReason(activeEpoch.summary.k50, activeEpoch.summary.partialPairs);
  const c = activeEpoch.coverage;

  return (
    <div ref={ref} className={s.root}>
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
              onClick={() => prevEpoch && selectEpoch(prevEpoch.first)}
              aria-label="Previous difficulty epoch"
              title="Previous difficulty epoch"
            >
              ‹
            </button>
            <select
              id={`${instanceKey}-epoch`}
              aria-label="Difficulty epoch"
              className={s.epochSelect}
              value={activeEpoch.first}
              onChange={(e) => selectEpoch(Number(e.target.value))}
            >
              {newestFirstEpochs.map((ep) => (
                <option key={ep.first} value={ep.first}>
                  {ep.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className={s.stepBtn}
              disabled={!nextEpoch}
              onClick={() => nextEpoch && selectEpoch(nextEpoch.first)}
              aria-label="Next difficulty epoch"
              title="Next difficulty epoch"
            >
              ›
            </button>
          </div>
          {activeEpoch.dates && (
            <InfoTip text={`${activeEpoch.shortRange} · ${activeEpoch.dates} · ${plural(activeEpoch.blocks, "block")}`}>
              <span className={s.epochLabel}>{plural(activeEpoch.blocks, "block")}</span>
            </InfoTip>
          )}
        </div>
        <div className={s.actions}>
          <button
            type="button"
            className={s.actionBtn}
            disabled={isDefaultSelection}
            onClick={resetSelection}
          >
            Reset
          </button>
          <button
            type="button"
            className={s.actionBtn}
            disabled={selectedIds.size === 0}
            onClick={clearSelection}
          >
            Clear
          </button>
        </div>
      </div>

      <div className={s.barWrap}>
        <svg
          width={w}
          height={SVG_H}
          viewBox={`0 0 ${w} ${SVG_H}`}
          role="img"
          aria-labelledby={descId}
          className={s.barSvg}
        >
          <desc id={descId}>
            Coalition share of {shareDisplay} ({fmtInt(evaluation.chosenBlocks)} of {fmtInt(tot)} blocks in{" "}
            {activeEpoch.shortRange}) held by {plural(evaluation.chosenCount, "chosen operator")} against one third and
            one half, with {fmtInt(c.unplacedBlocks)} unplaced and {fmtInt(c.minerBuiltBlocks)} miner-built blocks in
            the epoch total.
          </desc>
          <defs>
            <pattern id={hatchId} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1="0" y1="0" x2="0" y2="6" stroke="var(--sw-hatch)" strokeWidth="1.5" />
            </pattern>
          </defs>

          {/* 100% epoch backdrop */}
          <rect
            x={0}
            y={BAR_Y}
            width={w}
            height={BAR_H}
            fill="var(--sw-inset)"
            stroke="var(--sw-line-2)"
            strokeWidth={1}
          />

          {/* Miner-built slice on the right end (before unplaced) */}
          {c.minerBuiltBlocks > 0 && minerW > 0 && (
            <rect
              x={minerX}
              y={BAR_Y + 0.5}
              width={Math.max(1, minerW)}
              height={BAR_H - 1}
              fill="var(--sw-line-2)"
              fillOpacity={0.75}
              {...svgTipAttrs(minerBarTip(activeEpoch))}
            />
          )}

          {/* Unplaced blocks hatched at the far right edge so they are never hidden */}
          {c.unplacedBlocks > 0 && unplacedW > 0 && (
            <rect
              x={unplacedX}
              y={BAR_Y + 0.5}
              width={Math.max(1.5, unplacedW)}
              height={BAR_H - 1}
              fill={`url(#${hatchId})`}
              {...svgTipAttrs(unplacedBarTip(activeEpoch))}
            />
          )}

          {/* Chosen operator segments */}
          {chosenSegments.map((seg) => (
            <g key={seg.op.id}>
              <rect
                x={seg.x}
                y={BAR_Y}
                width={seg.segW}
                height={BAR_H}
                fill={seg.fill}
                {...svgTipAttrs(operatorTooltip(seg.op, activeEpoch))}
              />
              {seg.showLabel && (
                <text
                  x={seg.x + 8}
                  y={BAR_Y + BAR_H / 2 + 4}
                  fontSize={11}
                  fontWeight={600}
                  fill={contrastTextOnHex(seg.baseColor)}
                  pointerEvents="none"
                >
                  {seg.op.name}
                </text>
              )}
            </g>
          ))}

          {/* One third and half reference markers */}
          <line
            x1={thirdX}
            x2={thirdX}
            y1={BAR_Y - 5}
            y2={BAR_Y + BAR_H + 5}
            stroke="var(--sw-muted)"
            strokeWidth={1.5}
            strokeDasharray="5 3"
          />
          <text x={thirdX} y={11} textAnchor="middle" fontSize={11} fill="var(--sw-muted)">
            {narrow ? "⅓" : "one third"}
          </text>

          <line
            x1={halfX}
            x2={halfX}
            y1={BAR_Y - 5}
            y2={BAR_Y + BAR_H + 5}
            stroke="var(--sw-text-2)"
            strokeWidth={1.5}
            strokeDasharray="5 3"
          />
          <text x={halfX} y={11} textAnchor="middle" fontSize={11} fontWeight={600} fill="var(--sw-text-2)">
            {narrow ? "½" : "half"}
          </text>
        </svg>
      </div>

      <div className={s.readouts} aria-live="polite" aria-atomic="true">
        <div className={s.readout}>
          <b className={s.readoutValue}>{shareDisplay}</b>
          <span className={s.readoutLabel}>
            {plural(evaluation.chosenCount, "operator")} · {fmtInt(evaluation.chosenBlocks)} of {fmtInt(tot)} blocks
          </span>
        </div>

        <div className={s.readout}>
          <b
            className={`${s.readoutValue} ${
              evaluation.pastHalf ? s.readoutBad : evaluation.pastOneThird ? s.readoutWarn : ""
            }`}
          >
            {gapValue}
          </b>
          <span className={s.readoutLabel}>{gapSub}</span>
        </div>

        <div className={s.readout}>
          <b
            className={`${s.readoutValue} ${
              evaluation.confirmations.kind === "never"
                ? s.readoutBad
                : evaluation.confirmations.kind === "capped"
                  ? s.readoutWarn
                  : ""
            }`}
          >
            {confDisplay}
          </b>
          <span className={s.readoutLabel}>
            <InfoTip text={confTip}>{confSub}</InfoTip>
          </span>
        </div>
      </div>

      <p className={s.caveat}>
        Modelled (Bitcoin whitepaper): <strong>assuming template builders also direct the hashrate</strong>
        {activeEpoch.complete ? "." : " — current epoch so far."}
      </p>

      <div className={s.chipsSection}>
        <p className={s.chipsHint}>
          Pick operators; dashed ones would tip the coalition past half.
        </p>
        {activeEpoch.operators.length === 0 ? (
          <p className={s.caveat}>No template-building operators had credited blocks in this epoch.</p>
        ) : (
          <div className={s.chips} role="group" aria-label="Template-building operators">
            {activeEpoch.operators.map((op) => {
              const selected = selectedIds.has(op.id);
              const tipping = evaluation.tippingIds.has(op.id);
              const fill = poolFill(poolColour(op.leadPool));
              return (
                <button
                  key={op.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => toggleOperator(op.id)}
                  className={`${s.chip} ${selected ? s.chipSelected : ""} ${tipping ? s.chipTipping : ""}`}
                  {...tipAttrs(operatorTooltip(op, activeEpoch, { tipping }))}
                >
                  <span
                    className={s.swatch}
                    aria-hidden="true"
                    style={{
                      background: selected ? fill : "var(--sw-line-2)",
                      outline: selected ? undefined : `1px solid ${fill}`,
                    }}
                  />
                  <span>{op.name}</span>
                  <span className={s.chipPct}>{pct(op.blocks, tot)}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className={s.coverage}>
        <span>
          <InfoTip text={k50Tip}>
            Epoch minimum: {k50Text} for &gt;½, {k33Text} for &gt;⅓
          </InfoTip>
        </span>
        <span>
          <InfoTip text={coverageBreakdownTip(activeEpoch)}>
            Placed operators: {fmtInt(c.placedOperatorBlocks)} ({pct(c.placedOperatorBlocks, tot)})
          </InfoTip>
        </span>
        {c.minerBuiltBlocks > 0 && (
          <span className={s.coverageKey} {...tipAttrs(minerBarTip(activeEpoch))}>
            <i className={`${s.keySwatch} ${s.keyMiner}`} aria-hidden="true" />
            Miner-built: {fmtInt(c.minerBuiltBlocks)} ({pct(c.minerBuiltBlocks, tot)})
          </span>
        )}
        <span className={s.coverageKey} {...tipAttrs(unplacedBarTip(activeEpoch))}>
          <i className={`${s.keySwatch} sw-hatch`} aria-hidden="true" />
          Unplaced: {fmtInt(c.unplacedBlocks)} ({pct(c.unplacedBlocks, tot)})
          {c.unplacedBlocks > 0 && (
            <>
              {" "}
              (
              {[
                c.notOnFeedsBlocks > 0 ? `${fmtInt(c.notOnFeedsBlocks)} not on our feeds` : null,
                c.unidentifiedBlocks > 0 ? `${fmtInt(c.unidentifiedBlocks)} unidentified` : null,
                c.severalProvidersBlocks > 0 ? `${fmtInt(c.severalProvidersBlocks)} several providers` : null,
                c.otherUnplacedBlocks > 0 ? `${fmtInt(c.otherUnplacedBlocks)} other` : null,
              ]
                .filter(Boolean)
                .join(", ")}
              )
            </>
          )}
        </span>
        {c.provenBlocks !== null && (
          <span>
            <InfoTip text={coverageBreakdownTip(activeEpoch)}>
              Exact-match proven: {pct(c.provenBlocks, tot)}
            </InfoTip>
          </span>
        )}
        {c.partialPairsCount > 0 && (
          <span>
            <InfoTip text="Distinct operator pairs that shared exact mined block sets above chance while below the 80% template-provider bar (see hover on individual operators).">
              {plural(c.partialPairsCount, "partially sharing pair")}
            </InfoTip>
          </span>
        )}
      </div>
    </div>
  );
}
