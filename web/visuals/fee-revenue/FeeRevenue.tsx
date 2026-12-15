"use client";

import React, { useMemo } from "react";
import * as d3 from "d3";
import type { SettingsOf, VisualProps } from "../framework/types";
import { useFeeRevenue } from "../framework/data";
import { poolColor } from "../framework/poolColors";
import { useElementWidth } from "../framework/useElementWidth";
import { VisualMessage } from "../framework/VisualFrame";
import { feeRows, fmtDelta, type Unit } from "./selectors";
import type { feeRevenueSettings } from "./settings";

type Settings = SettingsOf<typeof feeRevenueSettings>;

const ROW = 26;
const MARGIN = { top: 22, right: 64, bottom: 36, left: 150 };

const fmtSats = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : "±"}${Math.abs(v).toLocaleString("en-US")} sats`;
const fmtAge = (ms: number) => (ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`);

export default function FeeRevenue({ settings, instanceKey }: VisualProps<typeof feeRevenueSettings>) {
  const s = settings as Settings;
  const unit = s.unit as Unit;
  const { data, loading, error } = useFeeRevenue(Number(s.window));
  const { ref, width } = useElementWidth<HTMLDivElement>();
  const shaped = useMemo(() => (data ? feeRows(data, unit) : null), [data, unit]);

  if (loading) return <VisualMessage>Loading coinbase values…</VisualMessage>;
  if (!data || !shaped || shaped.rows.length === 0) return <VisualMessage>{error ?? "No coinbase values counted yet."}</VisualMessage>;

  const { rows, domain } = shaped;
  const innerW = Math.max(200, width - MARGIN.left - MARGIN.right);
  const plotH = rows.length * ROW;
  const height = MARGIN.top + MARGIN.bottom + plotH;
  const x = d3.scaleLinear().domain(domain).range([0, innerW]);
  const y = d3.scaleBand<string>().domain(rows.map((r) => r.name)).range([0, plotH]).padding(0.25);
  const fees = data.median_fees_sats;

  return (
    <div ref={ref} className="w-full">
      <svg width={width} height={height} role="img" aria-labelledby={`${instanceKey}-desc`} className="text-foreground">
        <desc id={`${instanceKey}-desc`}>
          For each template provider, how much its latest template before each of the last {data.blocks} blocks paid compared
          with the median provider&apos;s, in {unit === "pct" ? "percent of the block's fees" : "sats"}. Dots are blocks, the bar
          spans the 10th to 90th percentile, the tick is the median.
        </desc>
        <g transform={`translate(${MARGIN.left},${MARGIN.top})`}>
          {x.ticks(8).map((t) => (
            <g key={t} transform={`translate(${x(t)},0)`}>
              <line y1={-6} y2={plotH} stroke="currentColor" strokeOpacity={t === 0 ? 0.6 : 0.12} strokeDasharray={t === 0 ? "4 3" : undefined} />
              <text y={plotH + 16} textAnchor="middle" fontSize={10} fill="currentColor" opacity={0.7}>
                {t === 0 ? "0" : fmtDelta(t, unit)}
              </text>
            </g>
          ))}
          <text x={x(0)} y={-10} textAnchor="middle" fontSize={10} fill="currentColor" opacity={0.7}>
            <title>
              {`The median provider's template at each block${fees !== null ? `; its fees: median ${Math.round(fees).toLocaleString("en-US")} sats per block` : ""}`}
            </title>
            = median provider
          </text>
          <text x={innerW} y={plotH + 30} textAnchor="end" fontSize={10} fill="currentColor" opacity={0.6}>paid more →</text>
          <text x={0} y={plotH + 30} fontSize={10} fill="currentColor" opacity={0.6}>← paid less</text>
          {rows.map((r) => {
            const cy = (y(r.name) ?? 0) + y.bandwidth() / 2;
            const color = poolColor(r.name);
            return (
              <g key={r.name}>
                <text x={-10} y={cy} dy="0.35em" textAnchor="end" fontSize={12} fill="currentColor">
                  <title>
                    {`${r.name}: ${r.n} blocks compared` +
                      (r.median !== null ? `, median ${fmtDelta(r.median, unit)}` : "") +
                      `\nFeeds: ${r.feeds.join(", ")}\nPools paid: ${r.pools.join(", ")}`}
                  </title>
                  {r.name.length > 20 ? r.name.slice(0, 19) + "…" : r.name}
                </text>
                {r.p10 !== null && r.p90 !== null && (
                  <line x1={x(Math.max(domain[0], r.p10))} x2={x(Math.min(domain[1], r.p90))} y1={cy} y2={cy}
                    stroke={color} strokeOpacity={0.3} strokeWidth={y.bandwidth() * 0.5} strokeLinecap="round" />
                )}
                {r.dots.map((d, i) => (
                  <circle key={d.height} cx={x(d.value)} cy={cy + ((i % 5) - 2) * 1.6} r={d.clipped ? 2.5 : 2}
                    fill={d.clipped ? "none" : color} stroke={d.clipped ? color : "none"} fillOpacity={0.6}>
                    <title>
                      {`${r.name} at height ${d.height.toLocaleString("en-US")}: ${fmtSats(d.delta_sats)}` +
                        (d.delta_pct !== null ? ` (${fmtDelta(d.delta_pct, "pct")} of the block's fees)` : "") +
                        ` against the median provider; its template was received ${fmtAge(d.age_ms)} before the block` +
                        (d.clipped ? " (off the scale)" : "")}
                    </title>
                  </circle>
                ))}
                {r.median !== null && (
                  <line x1={x(Math.max(domain[0], Math.min(domain[1], r.median)))} x2={x(Math.max(domain[0], Math.min(domain[1], r.median)))}
                    y1={cy - y.bandwidth() / 2} y2={cy + y.bandwidth() / 2} stroke={color} strokeWidth={3} />
                )}
                <text x={innerW + 8} y={cy} dy="0.35em" fontSize={11} fill="currentColor" className="tabular-nums">
                  {r.median !== null ? fmtDelta(r.median, unit) : "–"}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
      <p className="mt-2 text-xs text-muted-foreground" title="Skipped: blocks without an arrival time, or with fewer than 5 providers' templates before them. Ungrouped: templates of nodes that are no feed's template provider.">
        Heights {data.from_height.toLocaleString("en-US")}–{data.to_height.toLocaleString("en-US")}: {data.heights_compared.toLocaleString("en-US")} of{" "}
        {data.blocks.toLocaleString("en-US")} blocks compared
        {data.heights_skipped > 0 ? `, ${data.heights_skipped.toLocaleString("en-US")} skipped` : ""}
        {data.ungrouped > 0 ? `, ${data.ungrouped.toLocaleString("en-US")} ungrouped values` : ""}.
      </p>
    </div>
  );
}
