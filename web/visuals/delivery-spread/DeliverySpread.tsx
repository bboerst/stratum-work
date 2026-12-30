"use client";

import React, { useEffect, useId, useMemo, useState } from "react";
import * as d3 from "d3";
import type { SettingsOf, VisualProps } from "../framework/types";
import { useDeliverySpread } from "../framework/data";
import { poolColor } from "../framework/poolColors";
import { useElementWidth } from "../framework/useElementWidth";
import { VisualMessage } from "../framework/VisualFrame";
import { InfoTip } from "@/components/TouchTooltip";
import { svgTipAttrs, tipAttrs } from "@/lib/touchTooltip";
import { usePerfGate } from "@/lib/perfReady";
import type { DeliverySpreadWindow, PairSpreadSummary, PoolDeliverySpread } from "@/lib/deliverySpread";
import {
  consistencyLabel,
  fmtMs,
  fmtPct,
  fmtSignedMs,
  pairSignedDomain,
  shapeDeliverySpread,
  type ShapedDot,
  type ShapedPoolRow,
  type SpreadScope,
  type SpreadSort,
  type SpreadTiming,
} from "./selectors";
import type { deliverySpreadSettings } from "./settings";

type Settings = SettingsOf<typeof deliverySpreadSettings>;

const ROW_H = 28;
const TOP_M = 24;
const BOTTOM_M = 30;
const LABEL_W = 136;
const LABEL_W_NARROW = 92;
const SUM_W = 166;
const SUM_W_NARROW = 62;
const NARROW = 560;

const CLOCK_TIP =
  "Routine steady-state combined error bound across two collector machines is ~13–16 ms (chrony median 13.2–14.5 ms, p99 15.3–16.1 ms); rare transient clock steps can briefly exceed this band. Differences inside ±15 ms are not meaningful across separate machines.";

const LATENCY_TIP =
  "Modelled: subtracts each connection's half-RTT estimate (latency_ms = RTT/2). Assumes a symmetric network path (actual emission lies within [received − RTT, received]) and can lag for ~15–20 minutes after connect/reconnect while the kernel RTT estimate settles. Heights where any connection lacked a latency estimate are omitted from adjusted stats and counted in the footer.";

const VPN_TIP =
  "Connections routed through a VPN exit add tunnel delay and jitter, so they never enter timing comparisons (timing_source filter) and are reported only as excluded counts.";

const SCOPE_TABS: { value: SpreadScope; label: string }[] = [
  { value: "all", label: "All direct" },
  { value: "same_site", label: "Same-site" },
  { value: "cross_site", label: "Cross-site" },
];

const TIMING_TABS: { value: SpreadTiming; label: string }[] = [
  { value: "raw", label: "Observed (raw)" },
  { value: "adj", label: "−RTT/2 (modelled)" },
];

function dotTooltip(pool: string, dot: ShapedDot, scope: SpreadScope, timing: SpreadTiming): string {
  const pt = dot.point;
  const scopeLabel =
    scope === "all" ? "all direct connections" : scope === "same_site" ? "same-site pairs" : "cross-site pairs";
  const lines = [
    `${pool} · height ${dot.height.toLocaleString("en-US")}`,
    `${timing === "raw" ? "Observed" : "Modelled (−RTT/2)"} spread (${scopeLabel}): ${fmtMs(dot.value)}${dot.clipped === -1 ? " (below axis floor)" : dot.clipped === 1 ? " (off right edge)" : ""}`,
    `Template copy across connections: ${dot.sameTemplate ? "same template" : "different templates"}`,
  ];
  if (dot.leader) lines.push(`${scope === "cross_site" ? "Earliest site" : "Earliest connection"}: ${dot.leader}`);
  const ss = timing === "raw" ? pt.sr : pt.sa;
  const cs = timing === "raw" ? pt.cr : pt.ca;
  if (ss !== null || cs !== null) {
    const parts: string[] = [];
    if (ss !== null) parts.push(`same-site ${fmtMs(ss)}`);
    if (cs !== null) parts.push(`cross-site ${fmtMs(cs)}`);
    lines.push(`Breakdown: ${parts.join(" · ")}`);
  }
  return lines.join("\n");
}

function rowTooltip(r: ShapedPoolRow, scope: SpreadScope, timing: SpreadTiming, clockBoundMs: number): string {
  const src = r.source;
  const scopeDesc =
    scope === "all" ? "all direct connections" : scope === "same_site" ? "same-site pairs" : "cross-site pairs";
  const lines = [
    `${r.pool} (${src.connections.length} direct connections across ${src.sites.length} ${src.sites.length === 1 ? "site" : "sites"})`,
    `${timing === "raw" ? "Observed" : "Modelled (−RTT/2)"} median spread (${scopeDesc}): ${fmtMs(r.medianMs)} (IQR ${fmtMs(r.p25Ms)}–${fmtMs(r.p75Ms)}) across ${r.samples} ${r.samples === 1 ? "height" : "heights"}`,
    `Within ±${clockBoundMs} ms clock bound (${scopeDesc}): ${fmtPct(r.withinClockShare)}`,
  ];
  if (r.topConn) {
    const unit = scope === "cross_site" ? "site" : "connection";
    lines.push(
      `Most frequent first ${unit} (${scopeDesc}): ${r.topConn} (${fmtPct(r.topFirstShare)} earliest; ${fmtPct(r.topClearShare)} ahead by >${clockBoundMs} ms)`,
    );
  }
  lines.push(
    `Same template (${scopeDesc}): ${r.sameTemplateHeights} of ${r.samples} heights (${fmtPct(r.sameTemplateHeights / Math.max(1, r.samples))})`,
  );
  if (src.vpn_connections > 0) {
    lines.push(`${src.vpn_connections} VPN ${src.vpn_connections === 1 ? "connection" : "connections"} excluded from timing`);
  }
  lines.push("Click row for per-connection offsets and signed pair gaps.");
  return lines.join("\n");
}

function PairSignedStrip({
  pair,
  domain,
  timing,
  clockBoundMs,
}: {
  pair: PairSpreadSummary;
  domain: [number, number];
  timing: SpreadTiming;
  clockBoundMs: number;
}) {
  const descId = useId();
  const w = 132;
  const h = 18;
  const x = d3.scaleLinear().domain(domain).range([6, w - 6]).clamp(true);
  const med = timing === "raw" ? pair.raw_median_signed_ms : pair.adj_median_signed_ms;
  const p10 = timing === "raw" ? pair.raw_p10_signed_ms : pair.adj_p10_signed_ms;
  const p90 = timing === "raw" ? pair.raw_p90_signed_ms : pair.adj_p90_signed_ms;
  const mid = h / 2;

  return (
    <svg width={w} height={h} role="img" aria-labelledby={descId} className="inline-block align-middle text-foreground">
      <desc id={descId}>
        {`Signed gap ${pair.b} minus ${pair.a}: median ${fmtSignedMs(med)}, 10th to 90th percentile ${fmtSignedMs(p10)} to ${fmtSignedMs(p90)}`}
      </desc>
      <rect
        x={x(-clockBoundMs)}
        y={2}
        width={Math.max(2, x(clockBoundMs) - x(-clockBoundMs))}
        height={h - 4}
        fill="currentColor"
        fillOpacity={0.1}
      />
      <line x1={x(0)} x2={x(0)} y1={1} y2={h - 1} stroke="currentColor" strokeOpacity={0.4} strokeDasharray="2 2" />
      {p10 !== null && p90 !== null && (
        <line
          x1={x(p10)}
          x2={x(p90)}
          y1={mid}
          y2={mid}
          stroke="currentColor"
          strokeOpacity={0.35}
          strokeWidth={4}
          strokeLinecap="round"
        />
      )}
      {med !== null && (
        <circle
          cx={x(med)}
          cy={mid}
          r={3.5}
          fill={Math.abs(med) > clockBoundMs ? "#0ea5e9" : "currentColor"}
          fillOpacity={0.9}
        />
      )}
    </svg>
  );
}

function PoolDetailPanel({
  pool,
  timing,
  clockBoundMs,
  onClose,
}: {
  pool: PoolDeliverySpread;
  timing: SpreadTiming;
  clockBoundMs: number;
  onClose: () => void;
}) {
  const pairDomain = useMemo(() => pairSignedDomain(pool.pairs, timing, clockBoundMs), [pool.pairs, timing, clockBoundMs]);
  const th = "px-2 py-1 text-left font-normal text-muted-foreground whitespace-nowrap";
  const td = "px-2 py-1 align-middle whitespace-nowrap";

  return (
    <div className="mt-3 rounded-md border border-border bg-muted/20 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: poolColor(pool.pool) }} />
          <span>{pool.pool}</span>
          <span className="text-xs font-normal text-muted-foreground tabular-nums">
            {pool.comparable_heights} comparable {pool.comparable_heights === 1 ? "height" : "heights"} ·{" "}
            {pool.same_template_heights} same template · {pool.empty_first_heights} empty first job
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded border border-border px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground"
        >
          Close
        </button>
      </div>

      {/* Per-connection offsets from earliest direct connection */}
      <div className="mt-2">
        <div className="mb-1 font-medium text-foreground">
          Per-connection offset from pool&apos;s earliest direct connection ({timing === "raw" ? "observed" : "−RTT/2, modelled"})
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs tabular-nums">
            <thead>
              <tr className="border-b border-border">
                <th className={th}>Conn</th>
                <th className={th}>Site / replica</th>
                <th className={th}>Median lag</th>
                <th className={th}>p90 lag</th>
                <th className={th}>Earliest</th>
                <th className={th}>Ahead &gt;{clockBoundMs} ms</th>
                <th className={th}>Median RTT</th>
              </tr>
            </thead>
            <tbody>
              {pool.connections.map((c) => {
                const st = timing === "raw" ? c.raw : c.adj;
                return (
                  <tr key={c.label} className="border-b border-border/40">
                    <td className={`${td} font-semibold text-foreground`}>{c.label}</td>
                    <td className={`${td} text-muted-foreground`}>{c.site} / {c.replica}</td>
                    <td className={td}>{st.median_offset_ms !== null ? `+${fmtMs(st.median_offset_ms)}` : "–"}</td>
                    <td className={td}>{st.p90_offset_ms !== null ? `+${fmtMs(st.p90_offset_ms)}` : "–"}</td>
                    <td className={td}>
                      {st.heights > 0 ? `${st.first_count}/${st.heights} (${fmtPct(st.first_share)})` : "–"}
                    </td>
                    <td className={td}>
                      {st.heights > 0 ? `${st.clear_first_count}/${st.heights}` : "–"}
                    </td>
                    <td className={`${td} text-muted-foreground`}>
                      {fmtMs(c.median_rtt_ms)}
                      {c.missing_latency > 0 ? ` (${c.missing_latency} missing)` : ""}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Pairwise signed gaps */}
      {pool.pairs.length > 0 && (
        <div className="mt-3">
          <div className="mb-1 font-medium text-foreground">
            Pairwise signed gaps (positive = the connection after the minus sign arrived earlier)
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs tabular-nums">
              <thead>
                <tr className="border-b border-border">
                  <th className={th}>Pair</th>
                  <th className={th}>Scope</th>
                  <th className={th}>Signed median (p10–p90)</th>
                  <th className={th}>Median |gap|</th>
                  <th className={th}>a first / ±{clockBoundMs} ms / b first</th>
                </tr>
              </thead>
              <tbody>
                {pool.pairs.map((p) => {
                  const med = timing === "raw" ? p.raw_median_signed_ms : p.adj_median_signed_ms;
                  const absMed = timing === "raw" ? p.raw_median_abs_ms : p.adj_median_abs_ms;
                  const aFirst = timing === "raw" ? p.raw_a_first : p.adj_a_first;
                  const bFirst = timing === "raw" ? p.raw_b_first : p.adj_b_first;
                  const within = timing === "raw" ? p.raw_within_clock : p.adj_within_clock;
                  const n = timing === "raw" ? p.n_raw : p.n_adj;
                  return (
                    <tr key={`${p.a}-${p.b}`} className="border-b border-border/40">
                      <td className={`${td} font-medium text-foreground`}>
                        {p.b} − {p.a}
                        <span className="ml-1 text-muted-foreground font-normal">({n})</span>
                      </td>
                      <td className={td}>
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                          {p.same_site ? `same-site (${p.site_a})` : `${p.site_a} vs ${p.site_b}`}
                        </span>
                      </td>
                      <td className={td}>
                        <div className="inline-flex items-center gap-2">
                          <PairSignedStrip pair={p} domain={pairDomain} timing={timing} clockBoundMs={clockBoundMs} />
                          <span>{fmtSignedMs(med)}</span>
                        </div>
                      </td>
                      <td className={td}>{fmtMs(absMed)}</td>
                      <td className={`${td} text-muted-foreground`}>
                        {p.a}: {aFirst} · ±{clockBoundMs}: {within} · {p.b}: {bFirst}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Per-pool coverage caveats */}
      <p className="mt-2 text-[11px] text-muted-foreground tabular-nums">
        Coverage: {pool.comparable_heights} multi-connection heights
        {pool.single_conn_heights > 0 ? `, ${pool.single_conn_heights} single-connection` : ""}
        {pool.skipped_non_clean > 0 ? `, ${pool.skipped_non_clean} non-clean_jobs rows skipped` : ""}
        {pool.skipped_unestablished > 0 ? `, ${pool.skipped_unestablished} newly connected rows skipped` : ""}
        {timing === "adj" && pool.adj.heights_missing_latency > 0
          ? `, ${pool.adj.heights_missing_latency} heights omitted in adjusted mode (missing RTT estimate)`
          : ""}
        {pool.vpn_connections > 0 ? `, ${pool.vpn_connections} VPN excluded from timing` : ""}.
      </p>
    </div>
  );
}

export default function DeliverySpread({ settings, instanceKey }: VisualProps<typeof deliverySpreadSettings>) {
  const s = settings as Settings;
  const windowN = Number(s.window) as DeliverySpreadWindow;
  const { data, loading, error, retry } = useDeliverySpread(windowN);
  const { ref, width } = useElementWidth<HTMLDivElement>();

  const [scopeOverride, setScopeOverride] = useState<{ from: SpreadScope; value: SpreadScope } | null>(null);
  const scope: SpreadScope =
    scopeOverride && scopeOverride.from === s.scope ? scopeOverride.value : (s.scope as SpreadScope);
  const setScope = (next: SpreadScope) => setScopeOverride({ from: s.scope as SpreadScope, value: next });

  const [timingOverride, setTimingOverride] = useState<{ from: SpreadTiming; value: SpreadTiming } | null>(null);
  const timing: SpreadTiming =
    timingOverride && timingOverride.from === s.timing ? timingOverride.value : (s.timing as SpreadTiming);
  const setTiming = (next: SpreadTiming) => setTimingOverride({ from: s.timing as SpreadTiming, value: next });

  const [selectedPool, setSelectedPool] = useState<string | null>(null);

  usePerfGate("delivery-spread", !loading);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelectedPool(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const safeWidth = Math.max(280, width);
  const narrow = safeWidth < NARROW;

  const shaped = useMemo(
    () => (data ? shapeDeliverySpread(data, scope, timing, s.sort as SpreadSort, narrow) : null),
    [data, scope, timing, s.sort, narrow],
  );

  // Always render the measured wrapper so useElementWidth binds on first mount.
  if ((loading && !data) || (data && !data.complete && data.heights_loaded === 0 && !error)) {
    return (
      <div ref={ref} className="w-full">
        <VisualMessage>Loading per-connection delivery spread…</VisualMessage>
      </div>
    );
  }
  if (error && (!data || data.pools.length === 0)) {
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
  if (!data || !shaped || (shaped.rows.length === 0 && data.pools.length === 0)) {
    const singleN = data?.single_connection_feeds.length ?? 0;
    const uncompN = data?.uncomparable_multi_feeds?.length ?? 0;
    return (
      <div ref={ref} className="w-full">
        <VisualMessage>
          {singleN > 0 || uncompN > 0
            ? `No pool had two or more overlapping direct connections in the last ${windowN} blocks (${[
                singleN > 0 ? `${singleN} single-connection` : null,
                uncompN > 0 ? `${uncompN} multi-connection without overlapping eligible heights` : null,
              ]
                .filter(Boolean)
                .join(", ")}).`
            : "No multi-connection template timing recorded yet."}
        </VisualMessage>
      </div>
    );
  }

  const { rows, domain, ticks, unscopedCount } = shaped;
  const labelW = narrow ? LABEL_W_NARROW : LABEL_W;
  const sumW = narrow ? SUM_W_NARROW : SUM_W;
  const maxLabel = narrow ? 12 : 18;
  const innerW = Math.max(110, safeWidth - labelW - sumW);
  const plotH = Math.max(ROW_H, rows.length * ROW_H);
  const chartH = TOP_M + plotH + BOTTOM_M;
  const x = d3.scaleLog().domain(domain).range([0, innerW]).clamp(true);
  const clockX = x(data.clock_bound_ms);

  const activeDetail = selectedPool ? data.pools.find((p) => p.pool === selectedPool) ?? null : null;

  return (
    <div ref={ref} className="w-full">
      {/* Inline error banner when background refresh or partial load hit an error while keeping loaded chart visible */}
      {error && (
        <div
          role="alert"
          className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs text-foreground"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={retry}
            className="border border-border bg-card px-2 py-0.5 text-xs text-foreground hover:bg-muted"
          >
            Retry
          </button>
        </div>
      )}

      {/* Compact inline controls + legend */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Connection pair scope">
            {SCOPE_TABS.map((tab) => {
              const active = scope === tab.value;
              return (
                <button
                  key={tab.value}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setScope(tab.value)}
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
          <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Timing mode">
            {TIMING_TABS.map((tab) => {
              const active = timing === tab.value;
              return (
                <button
                  key={tab.value}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setTiming(tab.value)}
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
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-2 w-2 rounded-full bg-foreground/75" />
            same template
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-2 w-2 rounded-full border border-foreground/75" />
            different template
          </span>
          <InfoTip text={CLOCK_TIP}>±{data.clock_bound_ms} ms clock bound</InfoTip>
          {timing === "adj" && <InfoTip text={LATENCY_TIP}>modelled (RTT/2)</InfoTip>}
          {!data.complete && !error && (
            <span className="text-amber-600 dark:text-amber-400 tabular-nums">
              loading heights ({data.heights_loaded}/{data.heights_in_window})…
            </span>
          )}
        </div>
      </div>

      {rows.length === 0 ? (
        <VisualMessage>
          No pools had {scope === "same_site" ? "same-site" : "cross-site"} direct connection pairs in this window
          {timing === "adj" ? " with RTT estimates" : ""}.
        </VisualMessage>
      ) : (
        <svg
          width={safeWidth}
          height={chartH}
          role="img"
          aria-labelledby={`${instanceKey}-desc`}
          className="block w-full text-foreground select-none"
        >
          <desc id={`${instanceKey}-desc`}>
            Per-pool delivery spread between direct collector connections on each height&apos;s first clean_jobs
            template over heights {data.from_height ?? 0} to {data.to_height ?? 0} in milliseconds (log scale). Dots are
            heights (filled for identical template copies, hollow for different templates), bars span the interquartile
            range, vertical ticks mark the median, and the shaded band marks the ±{data.clock_bound_ms} ms steady-state
            two-machine clock error bound.
          </desc>

          <g transform={`translate(${labelW},${TOP_M})`}>
            {/* Steady-state two-machine clock-error floor (<= 15 ms) */}
            <rect
              x={0}
              y={-4}
              width={Math.max(2, clockX)}
              height={plotH + 4}
              fill="currentColor"
              fillOpacity={0.07}
              {...svgTipAttrs(CLOCK_TIP)}
            />
            <line
              x1={clockX}
              x2={clockX}
              y1={-6}
              y2={plotH}
              stroke="currentColor"
              strokeOpacity={0.5}
              strokeDasharray="4 3"
            />
            <text
              x={Math.min(innerW - 28, Math.max(24, clockX))}
              y={-10}
              textAnchor="middle"
              fontSize={10}
              fill="currentColor"
              opacity={0.75}
              {...svgTipAttrs(CLOCK_TIP)}
            >
              ±{data.clock_bound_ms} ms clock
            </text>

            {/* Vertical grid ticks */}
            {ticks.map((t) => (
              <g key={t} transform={`translate(${x(t)},0)`}>
                <line y1={-4} y2={plotH} stroke="currentColor" strokeOpacity={0.12} />
                <text
                  y={plotH + 16}
                  textAnchor="middle"
                  fontSize={10}
                  fill="currentColor"
                  opacity={0.72}
                  className="tabular-nums"
                >
                  {t >= 1000 ? `${t / 1000}s` : `${t} ms`}
                </text>
              </g>
            ))}
            <text x={innerW} y={plotH + 27} textAnchor="end" fontSize={10} fill="currentColor" opacity={0.6}>
              delivery spread (log ms) →
            </text>

            {/* One row per pool (identical encoding for every pool) */}
            {rows.map((r, i) => {
              const cy = i * ROW_H + ROW_H / 2;
              const color = poolColor(r.pool);
              const isSelected = selectedPool === r.pool;
              const rTip = rowTooltip(r, scope, timing, data.clock_bound_ms);
              const cLabel = consistencyLabel(r, data.clock_bound_ms);

              return (
                <g
                  key={r.pool}
                  onClick={() => setSelectedPool((prev) => (prev === r.pool ? null : r.pool))}
                  style={{ cursor: "pointer" }}
                >
                  {isSelected && (
                    <rect
                      x={-labelW}
                      y={i * ROW_H}
                      width={labelW + innerW + sumW}
                      height={ROW_H}
                      fill="currentColor"
                      fillOpacity={0.06}
                    />
                  )}
                  {i > 0 && (
                    <line
                      x1={-labelW}
                      x2={innerW + sumW}
                      y1={i * ROW_H}
                      y2={i * ROW_H}
                      stroke="currentColor"
                      strokeOpacity={0.07}
                    />
                  )}

                  {/* Pool colour dot + label */}
                  <circle cx={-labelW + 8} cy={cy} r={3.5} fill={color} />
                  <text
                    x={-10}
                    y={cy}
                    dy="0.35em"
                    textAnchor="end"
                    fontSize={12}
                    fill="currentColor"
                    fontWeight={isSelected ? 600 : 400}
                    {...svgTipAttrs(rTip)}
                  >
                    {r.pool.length > maxLabel ? `${r.pool.slice(0, maxLabel - 1)}…` : r.pool}
                  </text>

                  {/* IQR bar */}
                  {r.p25Ms !== null && r.p75Ms !== null && (
                    <line
                      x1={x(Math.max(domain[0], r.p25Ms))}
                      x2={x(Math.max(domain[0], r.p75Ms))}
                      y1={cy}
                      y2={cy}
                      stroke={color}
                      strokeOpacity={0.32}
                      strokeWidth={9}
                      strokeLinecap="round"
                    />
                  )}

                  {/* Per-height dots (capped by window <= 144) */}
                  {r.dots.map((d, di) => (
                    <circle
                      key={d.height}
                      cx={x(d.plotted)}
                      cy={cy + ((di % 5) - 2) * 1.7}
                      r={d.clipped !== 0 ? 2.5 : 2.1}
                      fill={d.sameTemplate ? color : "var(--sw-card, white)"}
                      stroke={color}
                      strokeWidth={d.sameTemplate ? 0 : 1.25}
                      fillOpacity={d.sameTemplate ? 0.65 : 1}
                      {...svgTipAttrs(dotTooltip(r.pool, d, scope, timing))}
                    />
                  ))}

                  {/* Median tick */}
                  {r.medianMs !== null && (
                    <line
                      x1={x(Math.max(domain[0], r.medianMs))}
                      x2={x(Math.max(domain[0], r.medianMs))}
                      y1={cy - 9}
                      y2={cy + 9}
                      stroke={color}
                      strokeWidth={3}
                    />
                  )}

                  {/* Right summary: median ms + leader consistency */}
                  <text
                    x={innerW + 8}
                    y={cy}
                    dy="0.35em"
                    fontSize={11}
                    fill="currentColor"
                    className="tabular-nums"
                    {...svgTipAttrs(rTip)}
                  >
                    <tspan fontWeight={500}>{fmtMs(r.medianMs)}</tspan>
                    {!narrow && (
                      <tspan dx={7} opacity={0.68}>
                        {cLabel}
                      </tspan>
                    )}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>
      )}

      {/* Click-to-inspect per-pool breakdown */}
      {activeDetail && (
        <PoolDetailPanel
          pool={activeDetail}
          timing={timing}
          clockBoundMs={data.clock_bound_ms}
          onClose={() => setSelectedPool(null)}
        />
      )}

      {/* Coverage footer (nothing dropped silently) */}
      <div className="mt-3 space-y-1 text-xs text-muted-foreground tabular-nums">
        <p>
          {data.from_height !== null && data.to_height !== null && (
            <>
              Heights {data.from_height.toLocaleString("en-US")}–{data.to_height.toLocaleString("en-US")}:{" "}
            </>
          )}
          {rows.length} {rows.length === 1 ? "pool" : "pools"} shown
          {unscopedCount > 0 ? ` (${unscopedCount} without ${scope.replace("_", "-")} pairs)` : ""}
          {data.single_connection_feeds.length > 0 && (
            <>
              {" · "}
              <span
                className="underline decoration-dotted underline-offset-2"
                {...tipAttrs(
                  `Single direct connection (no pair to compare): ${data.single_connection_feeds.map((f) => `${f.pool} (${f.site})`).join(", ")}`,
                )}
              >
                {data.single_connection_feeds.length} single-connection{" "}
                {data.single_connection_feeds.length === 1 ? "feed" : "feeds"}
              </span>
            </>
          )}
          {data.uncomparable_multi_feeds && data.uncomparable_multi_feeds.length > 0 && (
            <>
              {" · "}
              <span
                className="underline decoration-dotted underline-offset-2"
                {...tipAttrs(
                  `Multi-connection feeds with 0 comparable heights (no height had >= 2 overlapping eligible clean_jobs rows): ${data.uncomparable_multi_feeds.map((f) => `${f.pool} (${f.connections} conns)`).join(", ")}`,
                )}
              >
                {data.uncomparable_multi_feeds.length} uncomparable multi-connection{" "}
                {data.uncomparable_multi_feeds.length === 1 ? "feed" : "feeds"}
              </span>
            </>
          )}
          {data.vpn_connections_excluded > 0 && (
            <>
              {" · "}
              <InfoTip text={VPN_TIP}>
                {data.vpn_connections_excluded} VPN {data.vpn_connections_excluded === 1 ? "connection" : "connections"} excluded from timing
              </InfoTip>
            </>
          )}
          {(data.totals.skipped_non_clean > 0 || data.totals.skipped_unestablished > 0) && (
            <>
              {" · "}
              <span
                {...tipAttrs(
                  `Skipped rows: ${data.totals.skipped_non_clean} where the first template at the height had clean_jobs = false, and ${data.totals.skipped_unestablished} from connections absent at the previous height.`,
                )}
              >
                {data.totals.skipped_non_clean + data.totals.skipped_unestablished} rows skipped
              </span>
            </>
          )}
          {timing === "adj" && data.totals.missing_latency_rows > 0 && (
            <> · {data.totals.missing_latency_rows} rows missing RTT estimate</>
          )}
          . Click a pool row for per-connection offsets and signed pairs.
        </p>
      </div>
    </div>
  );
}
