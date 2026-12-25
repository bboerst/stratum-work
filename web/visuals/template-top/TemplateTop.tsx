"use client";

import React, { useEffect, useMemo, useState } from "react";
import * as d3 from "d3";
import type { SettingsOf, VisualProps } from "../framework/types";
import { useTemplateTop } from "../framework/data";
import { poolColor } from "../framework/poolColors";
import { useElementWidth } from "../framework/useElementWidth";
import { VisualMessage } from "../framework/VisualFrame";
import { InfoTip } from "@/components/TouchTooltip";
import { svgTipAttrs, tipAttrs } from "@/lib/touchTooltip";
import { usePerfGateHandle } from "@/lib/perfReady";
import {
  TEMPLATE_TOP_POSITIONS,
  type FeedPositionStats,
  type FeedTemplateTopSummary,
  type NodeRefPositionSummary,
  type TemplateTopPosition,
  type TemplateTopRange,
  type TemplateTopResponse,
} from "@/lib/templateTop";
import {
  feedDipSummary,
  fmtPct,
  fmtRate,
  focusPosition,
  heightDipSeries,
  logTicks,
  positionLogDomain,
  sortFeeds,
  utcHourDipBins,
  type PositionFocus,
  type SortKey,
} from "./selectors";
import type { templateTopSettings } from "./settings";

type Settings = SettingsOf<typeof templateTopSettings>;

const STRIP_W = 92;
const STRIP_H = 18;
const FOCUS_ROW_H = 28;
const FOCUS_TOP = 24;
const FOCUS_BOTTOM = 28;
const FOCUS_LABEL_W = 136;
const FOCUS_LABEL_W_NARROW = 92;
const FOCUS_SUM_W = 166;
const FOCUS_SUM_W_NARROW = 124;
const NARROW = 560;

const HONESTY_TIP =
  "Positions 1–15 show only the top of each template, never the minimum fee rate for next-block inclusion. " +
  "Every stored position is hash-verified against our node's mempool; an undecoded level means only that our " +
  "mempool candidates did not reproduce that merkle branch — never anything about the pool.";

const NODE_REF_TIP =
  "Our node's fee-ordered mempool projection at each height's median template time (ordered by ancestor fee rate, " +
  "parent block transactions excluded, matching backend/resolver.py). Displays each position's own fee rate (sat/vB).";

const FOCUS_TABS: { value: PositionFocus; label: string }[] = [
  { value: "all", label: "All (1, 3, 7, 15)" },
  { value: "1", label: "Pos 1" },
  { value: "3", label: "Pos 3" },
  { value: "7", label: "Pos 7" },
  { value: "15", label: "Pos 15" },
];

function posCellTip(
  feed: FeedTemplateTopSummary,
  pos: TemplateTopPosition,
  st: FeedPositionStats,
  ref: NodeRefPositionSummary,
): string {
  const lines = [
    `${feed.feed} · position ${pos}`,
    st.measured > 0
      ? `Fee rate: median ${fmtRate(st.p50)} sat/vB (IQR ${fmtRate(st.p25)}–${fmtRate(st.p75)} sat/vB)`
      : `Fee rate: no measured sets at position ${pos}`,
    ref.p50 !== null
      ? `Node mempool reference: median ${fmtRate(ref.p50)} sat/vB (IQR ${fmtRate(ref.p25)}–${fmtRate(ref.p75)})`
      : `Node mempool reference: unavailable`,
    `Decoded coverage: ${st.verified.toLocaleString("en-US")} of ${feed.sets.toLocaleString("en-US")} sets (${fmtPct(st.coverage)})`,
  ];
  if (st.missing_fee > 0) {
    lines.push(
      pos === 1 && feed.pos1_not_in_mempool > 0
        ? `Without mempool fee: ${st.missing_fee.toLocaleString("en-US")} (${feed.pos1_not_in_mempool.toLocaleString("en-US")} not in our mempool)`
        : `Without recorded mempool fee: ${st.missing_fee.toLocaleString("en-US")}`,
    );
  }
  if (st.compared > 0) {
    lines.push(
      `Vs height's node mempool (${st.compared.toLocaleString("en-US")} compared, modelled thresholds): ` +
        `${fmtPct(st.dip_half / st.compared)} dip (<50%), ${fmtPct(st.below_ref / st.compared)} below (<90%), ${fmtPct(st.above_ref / st.compared)} above (>110%)`,
    );
  }
  if (pos > 1 && st.coverage < 1) {
    lines.push("Undecoded sets mean only that our mempool candidates did not reproduce that merkle branch.");
  }
  return lines.join("\n");
}

function MiniRangeStrip({
  feed,
  pos,
  st,
  refSummary,
  domain,
}: {
  feed: FeedTemplateTopSummary;
  pos: TemplateTopPosition;
  st: FeedPositionStats;
  refSummary: NodeRefPositionSummary;
  domain: [number, number];
}) {
  const x = d3.scaleLog().domain(domain).range([5, STRIP_W - 5]).clamp(true);
  const color = poolColor(feed.feed);
  const mid = STRIP_H / 2;
  const zeroMedian = st.p50 === 0;
  const xOf = (v: number) => x(Math.max(domain[0], v));

  return (
    <svg width={STRIP_W} height={STRIP_H} role="img" className="inline-block align-middle text-foreground">
      <desc>
        {`${feed.feed} position ${pos}: ${st.p50 !== null ? `median ${fmtRate(st.p50)} sat/vB` : "no measured sets"}, decoded ${fmtPct(st.coverage)}`}
      </desc>
      <line x1={5} x2={STRIP_W - 5} y1={mid} y2={mid} stroke="currentColor" strokeOpacity={0.14} />
      {refSummary.p25 !== null && refSummary.p75 !== null && refSummary.p75 > 0 && (
        <rect
          x={xOf(refSummary.p25)}
          y={3}
          width={Math.max(2, xOf(refSummary.p75) - xOf(refSummary.p25))}
          height={STRIP_H - 6}
          rx={1}
          fill="currentColor"
          fillOpacity={0.1}
        />
      )}
      {refSummary.p50 !== null && refSummary.p50 > 0 && (
        <line
          x1={xOf(refSummary.p50)}
          x2={xOf(refSummary.p50)}
          y1={1}
          y2={STRIP_H - 1}
          stroke="currentColor"
          strokeOpacity={0.55}
          strokeDasharray="2 2"
        />
      )}
      {st.measured === 0 ? (
        <line
          x1={8}
          x2={STRIP_W - 8}
          y1={mid}
          y2={mid}
          stroke="currentColor"
          strokeOpacity={0.3}
          strokeWidth={2}
          strokeDasharray="3 3"
        />
      ) : (
        <>
          {st.p25 !== null && st.p75 !== null && (
            <line
              x1={xOf(st.p25)}
              x2={xOf(st.p75)}
              y1={mid}
              y2={mid}
              stroke={color}
              strokeOpacity={0.45}
              strokeWidth={5}
              strokeLinecap="round"
            />
          )}
          {st.p50 !== null && (
            <circle
              cx={xOf(st.p50)}
              cy={mid}
              r={3.5}
              fill={zeroMedian ? "var(--card, white)" : color}
              stroke={color}
              strokeWidth={zeroMedian ? 1.5 : 1}
            />
          )}
        </>
      )}
    </svg>
  );
}

function AllPositionsTable({
  data,
  feeds,
  onSelectPosition,
}: {
  data: TemplateTopResponse;
  feeds: FeedTemplateTopSummary[];
  onSelectPosition: (pos: PositionFocus) => void;
}) {
  const domains = useMemo(() => {
    const out = {} as Record<TemplateTopPosition, [number, number]>;
    for (const pos of TEMPLATE_TOP_POSITIONS) {
      out[pos] = positionLogDomain(feeds, data.node_ref[pos], pos);
    }
    return out;
  }, [feeds, data.node_ref]);

  const th = "px-2 py-1.5 text-left font-normal text-muted-foreground whitespace-nowrap";
  const td = "px-2 py-1.5 align-middle whitespace-nowrap";

  return (
    <div className="relative">
      <div className="overflow-x-auto">
        <table className="w-full text-xs sm:text-sm tabular-nums">
          <thead>
            <tr className="border-b border-border">
              <th className={th}>Feed</th>
              {TEMPLATE_TOP_POSITIONS.map((pos) => (
                <th key={pos} className={th}>
                  <button
                    type="button"
                    onClick={() => onSelectPosition(String(pos) as PositionFocus)}
                    className="inline-flex items-center gap-1 hover:text-foreground underline decoration-dotted underline-offset-2"
                    {...tipAttrs(`Focus position ${pos} with per-height and UTC hour-of-day dip charts`)}
                  >
                    <span>Pos {pos}</span>
                    <span className="text-[10px] opacity-70">(sat/vB)</span>
                  </button>
                </th>
              ))}
              <th className={th}>
                <InfoTip text="Modelled divergence: share of compared sets dipping below half (<50%) our node's mempool rate at the same height, plus position-1 transactions absent from our mempool record.">
                  Divergence
                </InfoTip>
              </th>
              <th className={th}>
                <InfoTip text="Share of each feed's distinct non-empty transaction sets hash-verified to positions 3, 7, and 15 (position 1 is always 100%). An undecoded level says nothing about the pool.">
                  Decoded (3 / 7 / 15)
                </InfoTip>
              </th>
            </tr>
          </thead>
          <tbody>
            {feeds.map((f) => {
              const div = feedDipSummary(f, null);
              const covTip =
                `${f.feed}: ${f.sets.toLocaleString("en-US")} distinct non-empty transaction sets across ${f.heights_seen.toLocaleString("en-US")} heights\n` +
                `Pos 1: 100% (${f.positions[1].verified.toLocaleString("en-US")})\n` +
                `Pos 3: ${fmtPct(f.positions[3].coverage)} (${f.positions[3].verified.toLocaleString("en-US")})\n` +
                `Pos 7: ${fmtPct(f.positions[7].coverage)} (${f.positions[7].verified.toLocaleString("en-US")})\n` +
                `Pos 15: ${fmtPct(f.positions[15].coverage)} (${f.positions[15].verified.toLocaleString("en-US")})\n` +
                "An undecoded level means only that our mempool candidates did not reproduce that merkle branch.";
              const divTip =
                `${f.feed}: ${div.dips.toLocaleString("en-US")} of ${div.compared.toLocaleString("en-US")} compared position-sets (${fmtPct(div.dipShare)}) dipped below 50% of our node's mempool; ` +
                `${div.below.toLocaleString("en-US")} (${fmtPct(div.belowShare)}) below 90%, ${div.above.toLocaleString("en-US")} above 110% (modelled thresholds).` +
                (f.pos1_not_in_mempool > 0
                  ? `\nPosition 1 not in our mempool: ${f.pos1_not_in_mempool.toLocaleString("en-US")} of ${f.sets.toLocaleString("en-US")} sets (${fmtPct(f.pos1_not_in_mempool / f.sets)}).`
                  : "");
              return (
                <tr key={f.feed} className="border-b border-border/40 hover:bg-muted/30">
                  <td className={td} {...tipAttrs(covTip)}>
                    <span
                      className="mr-2 inline-block h-2 w-2 rounded-full align-middle"
                      style={{ background: poolColor(f.feed) }}
                    />
                    <span className="font-medium text-foreground">{f.feed}</span>
                    <span className="ml-1.5 text-[11px] text-muted-foreground">
                      {f.sets.toLocaleString("en-US")}
                    </span>
                  </td>
                  {TEMPLATE_TOP_POSITIONS.map((pos) => {
                    const st = f.positions[pos];
                    return (
                      <td key={pos} className={td} {...tipAttrs(posCellTip(f, pos, st, data.node_ref[pos]))}>
                        <div className="inline-flex items-center gap-1.5">
                          <MiniRangeStrip
                            feed={f}
                            pos={pos}
                            st={st}
                            refSummary={data.node_ref[pos]}
                            domain={domains[pos]}
                          />
                          <span className="inline-block w-10 text-right text-foreground">
                            {fmtRate(st.p50)}
                          </span>
                        </div>
                      </td>
                    );
                  })}
                  <td className={td} {...tipAttrs(divTip)}>
                    <span className="text-foreground">
                      {div.dipShare !== null ? `${fmtPct(div.dipShare)} dip` : "–"}
                    </span>
                    {f.pos1_not_in_mempool > 0 && (
                      <span className="ml-1.5 rounded bg-muted px-1 py-0.5 text-[11px] text-muted-foreground">
                        {f.pos1_not_in_mempool} off-mp
                      </span>
                    )}
                  </td>
                  <td className={`${td} text-muted-foreground`} {...tipAttrs(covTip)}>
                    {fmtPct(f.positions[3].coverage)} · {fmtPct(f.positions[7].coverage)} ·{" "}
                    {fmtPct(f.positions[15].coverage)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div
        className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-linear-to-l from-card to-transparent md:hidden"
        aria-hidden="true"
      />
    </div>
  );
}

function FocusedPositionView({
  data,
  feeds,
  pos,
  width,
  instanceKey,
}: {
  data: TemplateTopResponse;
  feeds: FeedTemplateTopSummary[];
  pos: TemplateTopPosition;
  width: number;
  instanceKey: string;
}) {
  const refSummary = data.node_ref[pos];
  const domain = useMemo(() => positionLogDomain(feeds, refSummary, pos), [feeds, refSummary, pos]);
  const ticks = useMemo(() => logTicks(domain, width < NARROW ? 4 : 7), [domain, width]);
  const series = useMemo(
    () => heightDipSeries(data.heights, data.undecoded_heights, pos),
    [data.heights, data.undecoded_heights, pos],
  );
  const hourBins = useMemo(() => utcHourDipBins(data.heights, pos), [data.heights, pos]);

  const narrow = width < NARROW;
  const labelW = narrow ? FOCUS_LABEL_W_NARROW : FOCUS_LABEL_W;
  const sumW = narrow ? FOCUS_SUM_W_NARROW : FOCUS_SUM_W;
  const maxLabel = narrow ? 12 : 18;
  const innerW = Math.max(120, width - labelW - sumW);
  const plotH = feeds.length * FOCUS_ROW_H;
  const chartH = FOCUS_TOP + plotH + FOCUS_BOTTOM;
  const x = useMemo(() => d3.scaleLog().domain(domain).range([0, innerW]).clamp(true), [domain, innerW]);
  const xOf = (v: number) => x(Math.max(domain[0], v));

  // Height dip chart geometry (Bitcoin height axis)
  const fromH = data.from_height ?? (series.points[0]?.h ?? 0);
  const toH = data.to_height ?? (series.points[series.points.length - 1]?.h ?? fromH);
  const subH = 148;
  const subM = { top: 14, right: 10, bottom: 26, left: 34 };
  const heightChartW = narrow ? Math.max(240, width) : Math.max(240, Math.floor(width * 0.58) - 8);
  const hourChartW = narrow ? Math.max(240, width) : Math.max(200, width - heightChartW - 16);
  const hInnerW = Math.max(120, heightChartW - subM.left - subM.right);
  const hInnerH = subH - subM.top - subM.bottom - 8;
  const hx = d3.scaleLinear().domain([fromH - 0.5, toH + 0.5]).range([0, hInnerW]);
  const hy = d3.scaleLinear().domain([0, 1]).range([hInnerH, 0]);
  const hBarW = Math.max(1.5, Math.min(8, hInnerW / Math.max(1, toH - fromH + 1) - 0.5));

  // UTC hour-of-day dip chart geometry (integer hours 0..23)
  const uInnerW = Math.max(120, hourChartW - subM.left - subM.right);
  const uInnerH = subH - subM.top - subM.bottom - 8;
  const ux = d3.scaleBand<number>().domain(hourBins.map((b) => b.hour)).range([0, uInnerW]).padding(0.18);
  const uy = d3.scaleLinear().domain([0, 1]).range([uInnerH, 0]);

  return (
    <div className="space-y-4">
      <svg
        width={width}
        height={chartH}
        role="img"
        aria-labelledby={`${instanceKey}-pos-${pos}-desc`}
        className="text-foreground"
      >
        <desc id={`${instanceKey}-pos-${pos}-desc`}>
          Per-feed fee rates at template position {pos} in sat/vB (log scale, median and IQR) compared with our
          node&apos;s mempool across heights {fromH} to {toH}.
        </desc>
        <g transform={`translate(${labelW},${FOCUS_TOP})`}>
          {ticks.map((t) => (
            <g key={t} transform={`translate(${x(t)},0)`}>
              <line y1={-4} y2={plotH} stroke="currentColor" strokeOpacity={0.12} />
              <text y={plotH + 16} textAnchor="middle" fontSize={10} fill="currentColor" opacity={0.7} className="tabular-nums">
                {fmtRate(t)}
              </text>
            </g>
          ))}
          <text x={innerW} y={plotH + 26} textAnchor="end" fontSize={10} fill="currentColor" opacity={0.6}>
            sat/vB (log)
          </text>
          {refSummary.p25 !== null && refSummary.p75 !== null && refSummary.p75 > 0 && (
            <rect
              x={xOf(refSummary.p25)}
              y={-4}
              width={Math.max(2, xOf(refSummary.p75) - xOf(refSummary.p25))}
              height={plotH + 4}
              fill="currentColor"
              fillOpacity={0.08}
            />
          )}
          {refSummary.p50 !== null && refSummary.p50 > 0 && (
            <g>
              <line
                x1={xOf(refSummary.p50)}
                x2={xOf(refSummary.p50)}
                y1={-6}
                y2={plotH}
                stroke="currentColor"
                strokeOpacity={0.6}
                strokeDasharray="4 3"
              />
              <text
                x={Math.min(innerW - 24, Math.max(24, xOf(refSummary.p50)))}
                y={-10}
                textAnchor="middle"
                fontSize={10}
                fill="currentColor"
                opacity={0.75}
                {...svgTipAttrs(NODE_REF_TIP)}
              >
                node mempool {fmtRate(refSummary.p50)} sat/vB
              </text>
            </g>
          )}
          {feeds.map((f, i) => {
            const st = f.positions[pos];
            const cy = i * FOCUS_ROW_H + FOCUS_ROW_H / 2;
            const color = poolColor(f.feed);
            const tip = posCellTip(f, pos, st, refSummary);
            const dipShare = st.compared > 0 ? st.dip_half / st.compared : null;
            const zeroMedian = st.p50 === 0;
            return (
              <g key={f.feed}>
                {i > 0 && (
                  <line
                    x1={-labelW}
                    x2={innerW + sumW}
                    y1={i * FOCUS_ROW_H}
                    y2={i * FOCUS_ROW_H}
                    stroke="currentColor"
                    strokeOpacity={0.07}
                  />
                )}
                <text
                  x={-10}
                  y={cy}
                  dy="0.35em"
                  textAnchor="end"
                  fontSize={12}
                  fill="currentColor"
                  {...svgTipAttrs(tip)}
                >
                  {f.feed.length > maxLabel ? `${f.feed.slice(0, maxLabel - 1)}…` : f.feed}
                </text>
                {st.measured === 0 ? (
                  <line
                    x1={4}
                    x2={innerW - 4}
                    y1={cy}
                    y2={cy}
                    stroke="currentColor"
                    strokeOpacity={0.28}
                    strokeWidth={2}
                    strokeDasharray="4 4"
                    {...svgTipAttrs(tip)}
                  />
                ) : (
                  <g {...svgTipAttrs(tip)}>
                    {st.p25 !== null && st.p75 !== null && (
                      <line
                        x1={xOf(st.p25)}
                        x2={xOf(st.p75)}
                        y1={cy}
                        y2={cy}
                        stroke={color}
                        strokeOpacity={0.35}
                        strokeWidth={9}
                        strokeLinecap="round"
                      />
                    )}
                    {st.p50 !== null && (
                      <circle
                        cx={xOf(st.p50)}
                        cy={cy}
                        r={4.5}
                        fill={zeroMedian ? "var(--card, white)" : color}
                        stroke={color}
                        strokeWidth={zeroMedian ? 2 : 1}
                      />
                    )}
                  </g>
                )}
                <text
                  x={innerW + 8}
                  y={cy}
                  dy="0.35em"
                  fontSize={11}
                  fill="currentColor"
                  className="tabular-nums"
                  {...svgTipAttrs(tip)}
                >
                  <tspan>{fmtRate(st.p50)}</tspan>
                  <tspan dx={5} opacity={0.65}>
                    {fmtPct(st.coverage)}
                  </tspan>
                  {!narrow && dipShare !== null && (
                    <tspan dx={5} opacity={0.7}>
                      {fmtPct(dipShare)} dip
                    </tspan>
                  )}
                  {pos === 1 && f.pos1_not_in_mempool > 0 && (
                    <tspan dx={5} opacity={0.7}>
                      · {f.pos1_not_in_mempool} off
                    </tspan>
                  )}
                </text>
              </g>
            );
          })}
        </g>
      </svg>

      {/* Fee-rate dip distribution: by block height (Bitcoin time) and by UTC hour of day */}
      <div className={narrow ? "space-y-3" : "flex items-start gap-4"}>
        <div style={{ width: heightChartW }}>
          <div className="mb-1 flex items-baseline justify-between text-xs text-muted-foreground">
            <span className="font-medium text-foreground">
              Position {pos} dips by block height
            </span>
            <InfoTip text="Share of compared feed-sets at each closed height whose position fee rate was below half (<50%) our node's mempool reference (modelled threshold). Grey marks on the bottom strip are undecoded heights (gaps, never 0%).">
              &lt;50% of mempool
            </InfoTip>
          </div>
          <svg
            width={heightChartW}
            height={subH}
            role="img"
            aria-labelledby={`${instanceKey}-hdist-desc`}
            className="text-foreground"
          >
            <desc id={`${instanceKey}-hdist-desc`}>
              Share of feed-sets dipping below half our node&apos;s mempool fee rate at position {pos} for each height
              from {fromH} to {toH}.
            </desc>
            <g transform={`translate(${subM.left},${subM.top})`} className="text-muted-foreground">
              {[0, 0.5, 1].map((v) => (
                <g key={v}>
                  <line x1={0} x2={hInnerW} y1={hy(v)} y2={hy(v)} stroke="currentColor" strokeOpacity={0.14} />
                  <text x={-5} y={hy(v) + 3.5} textAnchor="end" fontSize={10} fill="currentColor" className="tabular-nums">
                    {v * 100}%
                  </text>
                </g>
              ))}
              {series.points.map((pt) => {
                const barH = pt.dipShare !== null ? Math.max(pt.dips > 0 ? 2 : 0, hInnerH - hy(pt.dipShare)) : 0;
                const tip =
                  `Height ${pt.h.toLocaleString("en-US")} (${new Date(pt.t * 1000).toLocaleString()})\n` +
                  `Position ${pos}: ${pt.dips} of ${pt.compared} compared sets dipped <50% (${fmtPct(pt.dipShare)})\n` +
                  `Node mempool ref: ${fmtRate(pt.refRate)} sat/vB` +
                  (pos === 1 && pt.pos1Missing > 0 ? `\nPos-1 not in mempool: ${pt.pos1Missing} of ${pt.sets} sets` : "");
                return (
                  <g key={pt.h} {...svgTipAttrs(tip)}>
                    <rect
                      x={hx(pt.h) - hBarW / 2}
                      y={0}
                      width={hBarW}
                      height={hInnerH}
                      fill="transparent"
                    />
                    {barH > 0 && (
                      <rect
                        x={hx(pt.h) - hBarW / 2}
                        y={hInnerH - barH}
                        width={hBarW}
                        height={barH}
                        fill="currentColor"
                        className="text-sky-500"
                        fillOpacity={0.8}
                      />
                    )}
                  </g>
                );
              })}
              {series.gaps.map((g) => {
                const label =
                  g.from === g.to
                    ? `Height ${g.from.toLocaleString("en-US")}: not decoded (no data, never 0%)`
                    : `Heights ${g.from.toLocaleString("en-US")}–${g.to.toLocaleString("en-US")}: not decoded (no data, never 0%)`;
                return (
                  <rect
                    key={g.from}
                    x={hx(g.from - 0.5)}
                    y={hInnerH + 3}
                    width={Math.max(2.5, hx(g.to + 0.5) - hx(g.from - 0.5))}
                    height={4}
                    rx={1}
                    fill="currentColor"
                    fillOpacity={0.45}
                    {...svgTipAttrs(label)}
                  />
                );
              })}
              <text x={0} y={hInnerH + 20} fontSize={10} fill="currentColor" className="tabular-nums">
                {fromH.toLocaleString("en-US")}
              </text>
              <text x={hInnerW} y={hInnerH + 20} textAnchor="end" fontSize={10} fill="currentColor" className="tabular-nums">
                {toH.toLocaleString("en-US")}
              </text>
            </g>
          </svg>
        </div>

        <div style={{ width: hourChartW }}>
          <div className="mb-1 flex items-baseline justify-between text-xs text-muted-foreground">
            <span className="font-medium text-foreground">By UTC hour of day</span>
            <span>00–23 UTC</span>
          </div>
          <svg
            width={hourChartW}
            height={subH}
            role="img"
            aria-labelledby={`${instanceKey}-udist-desc`}
            className="text-foreground"
          >
            <desc id={`${instanceKey}-udist-desc`}>
              Share of compared feed-sets at position {pos} dipping below half our node&apos;s mempool fee rate by UTC
              hour of day across heights {fromH} to {toH}.
            </desc>
            <g transform={`translate(${subM.left},${subM.top})`} className="text-muted-foreground">
              {[0, 0.5, 1].map((v) => (
                <g key={v}>
                  <line x1={0} x2={uInnerW} y1={uy(v)} y2={uy(v)} stroke="currentColor" strokeOpacity={0.14} />
                  <text x={-5} y={uy(v) + 3.5} textAnchor="end" fontSize={10} fill="currentColor" className="tabular-nums">
                    {v * 100}%
                  </text>
                </g>
              ))}
              {hourBins.map((b) => {
                const bx = ux(b.hour) ?? 0;
                const bw = ux.bandwidth();
                const hh = String(b.hour).padStart(2, "0");
                const tip =
                  `${hh}:00–${hh}:59 UTC (${b.heights} height${b.heights === 1 ? "" : "s"})\n` +
                  (b.compared > 0
                    ? `Position ${pos}: ${b.dips.toLocaleString("en-US")} of ${b.compared.toLocaleString("en-US")} compared sets dipped <50% (${fmtPct(b.dipShare)})`
                    : `No compared sets at position ${pos} in this UTC hour`) +
                  (pos === 1 && b.pos1Missing > 0
                    ? `\nPos-1 not in mempool: ${b.pos1Missing.toLocaleString("en-US")} of ${b.sets.toLocaleString("en-US")} sets`
                    : "");
                const barH = b.dipShare !== null ? Math.max(b.dips > 0 ? 2 : 0, uInnerH - uy(b.dipShare)) : 0;
                return (
                  <g key={b.hour} {...svgTipAttrs(tip)}>
                    <rect x={bx} y={0} width={bw} height={uInnerH} fill="transparent" />
                    {b.compared === 0 ? (
                      <rect x={bx} y={uInnerH + 3} width={bw} height={4} rx={1} fill="currentColor" fillOpacity={0.35} />
                    ) : (
                      barH > 0 && (
                        <rect
                          x={bx}
                          y={uInnerH - barH}
                          width={bw}
                          height={barH}
                          fill="currentColor"
                          className="text-sky-500"
                          fillOpacity={0.8}
                        />
                      )
                    )}
                    {b.hour % 6 === 0 && (
                      <text x={bx + bw / 2} y={uInnerH + 20} textAnchor="middle" fontSize={10} fill="currentColor" className="tabular-nums">
                        {hh}
                      </text>
                    )}
                  </g>
                );
              })}
            </g>
          </svg>
        </div>
      </div>
    </div>
  );
}

export default function TemplateTop({ settings, instanceKey }: VisualProps<typeof templateTopSettings>) {
  const s = settings as Settings;
  const range = Number(s.range) as TemplateTopRange;
  const { data, loading, error, retry } = useTemplateTop(range);
  const { ref, width } = useElementWidth<HTMLDivElement>();
  const setPerfReady = usePerfGateHandle("template-top");

  const [override, setOverride] = useState<{ from: PositionFocus; value: PositionFocus } | null>(null);
  const focus: PositionFocus = override && override.from === s.position ? override.value : (s.position as PositionFocus);
  const setFocus = (next: PositionFocus) => setOverride({ from: s.position as PositionFocus, value: next });
  const focusedPos = focusPosition(focus);

  const feeds = useMemo(
    () => (data ? sortFeeds(data.feeds, s.sort as SortKey, focusedPos) : []),
    [data, s.sort, focusedPos],
  );

  useEffect(() => {
    setPerfReady(!loading);
  }, [loading, setPerfReady]);

  if (loading && !data) {
    return (
      <div ref={ref} className="w-full">
        <VisualMessage>Loading decoded template positions…</VisualMessage>
      </div>
    );
  }
  if (error) {
    return (
      <div ref={ref} className="w-full">
        <VisualMessage>
          <div className="flex flex-col items-center gap-2 text-center" role="alert">
            <span>{error}</span>
            <button
              type="button"
              onClick={retry}
              className="border border-border px-2.5 py-1 text-xs text-foreground hover:bg-muted"
            >
              Retry
            </button>
          </div>
        </VisualMessage>
      </div>
    );
  }
  if (!data || feeds.length === 0) {
    return (
      <div ref={ref} className="w-full">
        <VisualMessage>No decoded template positions available in this range yet.</VisualMessage>
      </div>
    );
  }

  const cov3 = data.totals.sets > 0 ? data.totals.verified[3] / data.totals.sets : 0;
  const cov7 = data.totals.sets > 0 ? data.totals.verified[7] / data.totals.sets : 0;
  const cov15 = data.totals.sets > 0 ? data.totals.verified[15] / data.totals.sets : 0;

  return (
    <div ref={ref} className="w-full">
      {/* Position focus tabs + compact legend & honesty caveat */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Template position focus">
          {FOCUS_TABS.map((tab) => {
            const active = focus === tab.value;
            return (
              <button
                key={tab.value}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFocus(tab.value)}
                className={`rounded border px-2 py-0.5 text-xs transition-colors ${
                  active
                    ? "border-foreground bg-foreground text-background font-medium"
                    : "border-border text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>
            <span className="mr-1 inline-block h-2.5 w-0 border-l border-dashed border-foreground/70 align-middle" />
            node mempool median
          </span>
          <span>
            <span className="mr-1 inline-block h-2 w-2 rounded-full bg-sky-500 align-middle" />
            feed median + IQR
          </span>
          <InfoTip text={HONESTY_TIP}>top 1–15 only · undecoded levels are neutral</InfoTip>
          {!data.complete && (
            <span className="text-amber-600 dark:text-amber-400">
              loading older heights ({data.totals.heights_loaded}/{data.totals.heights_decoded})…
            </span>
          )}
        </div>
      </div>

      {/* Node mempool reference strip */}
      <div
        className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded border border-border/60 bg-muted/25 px-2.5 py-1.5 text-xs tabular-nums"
        {...tipAttrs(NODE_REF_TIP)}
      >
        <span className="font-medium text-foreground">Node mempool reference (median · IQR sat/vB):</span>
        {TEMPLATE_TOP_POSITIONS.map((pos) => {
          const r = data.node_ref[pos];
          const isFocused = focusedPos === pos;
          return (
            <button
              key={pos}
              type="button"
              onClick={() => setFocus(isFocused ? "all" : (String(pos) as PositionFocus))}
              className={`rounded px-1 py-0.5 text-left hover:bg-muted ${isFocused ? "bg-muted font-medium text-foreground" : "text-muted-foreground"}`}
            >
              Pos {pos}:{" "}
              <span className="text-foreground">{fmtRate(r.p50)}</span>
              {r.p25 !== null && r.p75 !== null && (
                <span className="ml-1 opacity-75">
                  ({fmtRate(r.p25)}–{fmtRate(r.p75)})
                </span>
              )}
            </button>
          );
        })}
      </div>

      {focusedPos === null ? (
        <AllPositionsTable data={data} feeds={feeds} onSelectPosition={setFocus} />
      ) : (
        <FocusedPositionView
          data={data}
          feeds={feeds}
          pos={focusedPos}
          width={Math.max(300, width)}
          instanceKey={instanceKey}
        />
      )}

      {/* Coverage & measurement boundary footer */}
      <p
        className="mt-3 text-xs text-muted-foreground tabular-nums"
        {...tipAttrs(
          `${HONESTY_TIP} ` +
            `Undecoded heights in window: ${data.undecoded_heights.length}. ` +
            `Modelled divergence thresholds: below <${Math.round(data.below_ref_ratio * 100)}%, dip <${Math.round(data.dip_ratio * 100)}%, above >${Math.round(data.above_ref_ratio * 100)}% of the height's node mempool reference.`,
        )}
      >
        {data.from_height !== null && data.to_height !== null && (
          <>
            Heights {data.from_height.toLocaleString("en-US")}–{data.to_height.toLocaleString("en-US")}:{" "}
          </>
        )}
        {data.totals.heights_loaded.toLocaleString("en-US")} of{" "}
        {data.totals.heights_in_window.toLocaleString("en-US")} heights decoded · {feeds.length} feeds ·{" "}
        {data.totals.sets.toLocaleString("en-US")} transaction sets (decoded pos 3: {fmtPct(cov3)}, pos 7:{" "}
        {fmtPct(cov7)}, pos 15: {fmtPct(cov15)}
        {data.totals.pos1_not_in_mempool > 0
          ? `; ${data.totals.pos1_not_in_mempool.toLocaleString("en-US")} pos-1 txids not in our mempool`
          : ""}
        ).
      </p>
    </div>
  );
}
