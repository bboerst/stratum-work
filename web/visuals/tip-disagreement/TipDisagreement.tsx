"use client";

import React, { useMemo, useState } from "react";
import Link from "next/link";
import * as d3 from "d3";
import type { SettingsOf, VisualProps } from "../framework/types";
import { useTipDisagreement } from "../framework/data";
import { poolColor } from "../framework/poolColors";
import { useElementWidth } from "../framework/useElementWidth";
import { VisualMessage } from "../framework/VisualFrame";
import { usePerfGate } from "@/lib/perfReady";
import { svgTipAttrs, tipAttrs } from "@/lib/touchTooltip";
import type { DisagreementKind, HeightDisagreement } from "@/lib/tipDisagreement";
import {
  computeHeightTicks,
  eventTooltip,
  formatLag,
  formatLagExact,
  KIND_LABEL,
  KIND_SHORT,
  poolTooltip,
  shapeTipDisagreement,
  type Sort,
} from "./selectors";
import type { tipDisagreementSettings } from "./settings";

type Settings = SettingsOf<typeof tipDisagreementSettings>;

const ROW_H = 26;
const MARGIN_TOP = 24;
const MARGIN_BOTTOM = 28;
const NARROW_W = 520;

// High-contrast colours that stay distinct in both light and dark themes; shape also differentiates every kind.
const KIND_COLOR: Record<DisagreementKind, string> = {
  reversion: "#dc2626",
  old_tip: "#d97706",
  stale_parent: "#7c3aed",
};

interface SelectedMark {
  pool: string;
  event: HeightDisagreement;
}

function EventGlyph({
  x,
  y,
  kind,
  timed,
  selected,
}: {
  x: number;
  y: number;
  kind: DisagreementKind;
  timed: boolean;
  selected: boolean;
}) {
  const color = KIND_COLOR[kind];
  const r = selected ? 5.5 : 4.2;
  // --card is a bare HSL triplet in globals.css, so wrap in hsl(...) so hollow VPN markers match card surface in both themes.
  const fill = timed ? color : "hsl(var(--card))";
  const stroke = selected ? "currentColor" : color;
  const strokeWidth = selected ? 1.8 : timed ? 0.8 : 1.6;

  if (kind === "reversion") {
    const pts = `${x},${y - r} ${x + r},${y} ${x},${y + r} ${x - r},${y}`;
    return <polygon points={pts} fill={fill} stroke={stroke} strokeWidth={strokeWidth} />;
  }
  if (kind === "stale_parent") {
    return (
      <rect
        x={x - r * 0.85}
        y={y - r * 0.85}
        width={r * 1.7}
        height={r * 1.7}
        rx={1}
        fill={fill}
        stroke={stroke}
        strokeWidth={strokeWidth}
      />
    );
  }
  return <circle cx={x} cy={y} r={r * 0.9} fill={fill} stroke={stroke} strokeWidth={strokeWidth} />;
}

export default function TipDisagreement({ settings, instanceKey }: VisualProps<typeof tipDisagreementSettings>) {
  const s = settings as Settings;
  const { data, loading, warming, warmupTimedOut, error, retry } = useTipDisagreement(Number(s.window));
  const { ref, width } = useElementWidth<HTMLDivElement>();
  const [selected, setSelected] = useState<SelectedMark | null>(null);

  const shaped = useMemo(
    () => (data ? shapeTipDisagreement(data, s.sort as Sort, s.showQuiet) : null),
    [data, s.sort, s.showQuiet],
  );

  usePerfGate("tip-disagreement", !loading);

  // Keep the measured wrapper mounted in every state so useElementWidth attaches on first render.
  if (loading) {
    return (
      <div ref={ref} className="w-full min-w-0">
        <VisualMessage>Loading tip disagreements…</VisualMessage>
      </div>
    );
  }
  if (!data || !shaped) {
    return (
      <div ref={ref} className="w-full min-w-0">
        <VisualMessage>
          <div className="flex flex-col items-center gap-2 text-center" role={error ? "alert" : undefined}>
            <span>{error ?? "No tip disagreement data recorded yet."}</span>
            {error && (
              <button
                type="button"
                onClick={retry}
                className="rounded border border-border px-2.5 py-1 text-xs text-foreground hover:bg-muted"
              >
                Retry
              </button>
            )}
          </div>
        </VisualMessage>
      </div>
    );
  }

  if (data.pools.length === 0) {
    return (
      <div ref={ref} className="w-full min-w-0">
        <VisualMessage>
          <div className="flex flex-col items-center gap-2 text-center">
            <span>
              {data.load_error
                ? data.load_error
                : !data.complete && warming
                  ? `Loading blocks (${data.loaded_heights} of ${data.blocks} loaded)…`
                  : `No Bitcoin templates recorded between heights ${data.from_height.toLocaleString("en-US")} and ${data.to_height.toLocaleString("en-US")}.`}
            </span>
            {(data.load_error || warmupTimedOut) && (
              <button
                type="button"
                onClick={retry}
                className="rounded border border-border px-2.5 py-1 text-xs text-foreground hover:bg-muted"
              >
                Retry
              </button>
            )}
          </div>
        </VisualMessage>
      </div>
    );
  }

  const narrow = width < NARROW_W;
  // At 360px viewports (~294px inner width), keep 10-char 11px labels strictly clear of the left pool dot.
  const left = narrow ? 88 : 148;
  const right = shaped.anyDisagreements ? (narrow ? 48 : 124) : narrow ? 34 : 56;
  const maxLabel = narrow ? 10 : 19;
  const labelFontSize = narrow ? 11 : 12;
  const svgW = Math.max(200, width);
  const innerW = Math.max(64, svgW - left - right);

  const { rows } = shaped;
  const plotH = Math.max(ROW_H, rows.length * ROW_H);
  const svgH = MARGIN_TOP + MARGIN_BOTTOM + plotH;

  const x = d3
    .scaleLinear()
    .domain([data.from_height - 0.5, data.to_height + 0.5])
    .range([0, innerW]);
  const y = d3
    .scaleBand<string>()
    .domain(rows.map((r) => r.pool))
    .range([0, plotH])
    .padding(0.18);

  const finalTicks = computeHeightTicks(data.from_height, data.to_height, innerW, x, narrow ? 62 : 76);

  const activeSelected =
    selected &&
    data.pools.some((p) => p.pool === selected.pool && p.events.some((e) => e.height === selected.event.height))
      ? selected
      : null;

  const filteredParts: string[] = [];
  if (data.filtered.brief_lag_templates > 0) {
    filteredParts.push(
      `${data.filtered.brief_lag_templates.toLocaleString("en-US")} under ${formatLag(data.lag_threshold_ms)} transition spread`,
    );
  }
  if (data.filtered.delayed_copy_templates > 0) {
    filteredParts.push(
      `${data.filtered.delayed_copy_templates.toLocaleString("en-US")} delayed copies`,
    );
  }
  if (data.filtered.resend_templates > 0) {
    filteredParts.push(`${data.filtered.resend_templates.toLocaleString("en-US")} re-sends`);
  }
  if (data.filtered.reconnect_templates > 0) {
    filteredParts.push(`${data.filtered.reconnect_templates.toLocaleString("en-US")} reconnects`);
  }

  return (
    <div ref={ref} className="w-full min-w-0 space-y-2">
      {!data.complete && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground"
          role="status"
        >
          <span>
            {data.load_error
              ? `${data.load_error} (${data.loaded_heights} of ${data.blocks} blocks loaded)`
              : warming
                ? `Loading older blocks (${data.loaded_heights} of ${data.blocks} loaded)…`
                : `Loaded ${data.loaded_heights} of ${data.blocks} blocks; older blocks are still warming.`}
          </span>
          {(data.load_error || warmupTimedOut) && (
            <button
              type="button"
              onClick={retry}
              className="rounded border border-border px-2 py-0.5 text-xs text-foreground hover:bg-muted"
            >
              Retry
            </button>
          )}
        </div>
      )}

      {!shaped.anyDisagreements && (
        <p className="text-xs text-muted-foreground">
          No fresh old-tip disagreements detected across heights {data.from_height.toLocaleString("en-US")}–
          {data.to_height.toLocaleString("en-US")} ({data.coverage.multi_conn_pools} pools with 2+ timeable connections).
        </p>
      )}

      {shaped.anyDisagreements && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {shaped.anyReversions && (
            <span className="inline-flex items-center gap-1.5">
              <svg width={10} height={10} role="img" className="shrink-0">
                <desc>Reversion marker</desc>
                <polygon points="5,1 9,5 5,9 1,5" fill={KIND_COLOR.reversion} />
              </svg>
              {KIND_SHORT.reversion}
            </span>
          )}
          {shaped.anyOldTip && (
            <span className="inline-flex items-center gap-1.5">
              <svg width={10} height={10} role="img" className="shrink-0">
                <desc>Old-tip lag marker</desc>
                <circle cx={5} cy={5} r={4} fill={KIND_COLOR.old_tip} />
              </svg>
              {KIND_SHORT.old_tip} (≥ {formatLag(data.lag_threshold_ms)})
            </span>
          )}
          {shaped.anyStaleParent && (
            <span className="inline-flex items-center gap-1.5">
              <svg width={10} height={10} role="img" className="shrink-0">
                <desc>Stale parent marker</desc>
                <rect x={1.5} y={1.5} width={7} height={7} rx={1} fill={KIND_COLOR.stale_parent} />
              </svg>
              {KIND_SHORT.stale_parent}
            </span>
          )}
          {shaped.anyUntimedVpn && (
            <span className="inline-flex items-center gap-1.5">
              <svg width={10} height={10} role="img" className="shrink-0">
                <desc>Untimed VPN marker</desc>
                <polygon points="5,1 9,5 5,9 1,5" fill="hsl(var(--card))" stroke={KIND_COLOR.reversion} strokeWidth={1.6} />
              </svg>
              Untimed (VPN)
            </span>
          )}
        </div>
      )}

      {rows.length === 0 ? (
        <VisualMessage>
          No pools had tip disagreements in this window
          {shaped.hiddenQuiet > 0 ? ` (${shaped.hiddenQuiet} quiet pools hidden by settings).` : "."}
        </VisualMessage>
      ) : (
        <svg
          width={svgW}
          height={svgH}
          role="img"
          aria-labelledby={`${instanceKey}-desc`}
          className="block max-w-full text-foreground"
        >
          <desc id={`${instanceKey}-desc`}>
            Per-pool strip across Bitcoin block heights {data.from_height.toLocaleString("en-US")} to{" "}
            {data.to_height.toLocaleString("en-US")}. Lines show observed blocks (gaps indicate unobserved heights);
            marks flag blocks where a connection sent fresh old-tip work or reverted after another connection moved on.
          </desc>
          <g transform={`translate(${left},${MARGIN_TOP})`}>
            <text x={-8} y={-8} textAnchor="end" fontSize={10} fill="currentColor" opacity={0.65}>
              Pool
            </text>
            <text x={0} y={-8} fontSize={10} fill="currentColor" opacity={0.65}>
              Block heights
            </text>
            <text x={innerW + 6} y={-8} fontSize={10} fill="currentColor" opacity={0.65}>
              {shaped.anyDisagreements ? (narrow ? "Blocks" : "Blocks · max lag") : "Conns"}
            </text>

            {finalTicks.map((t) => (
              <g key={t} transform={`translate(${x(t)},0)`}>
                <line y1={0} y2={plotH} stroke="currentColor" strokeOpacity={0.1} />
                <text
                  y={plotH + 15}
                  textAnchor="middle"
                  fontSize={10}
                  fill="currentColor"
                  opacity={0.7}
                  className="tabular-nums"
                >
                  {t.toLocaleString("en-US")}
                </text>
              </g>
            ))}

            {rows.map((r) => {
              const bandY = y(r.pool) ?? 0;
              const cy = bandY + y.bandwidth() / 2;
              const color = poolColor(r.pool);
              const label = r.pool.length > maxLabel ? r.pool.slice(0, maxLabel - 1) + "…" : r.pool;
              const singleConn = r.timed_conns < 2;
              return (
                <g key={r.pool}>
                  <circle cx={-left + 6} cy={cy} r={3} fill={color} />
                  <text
                    x={-8}
                    y={cy}
                    dy="0.35em"
                    textAnchor="end"
                    fontSize={labelFontSize}
                    fill="currentColor"
                    opacity={r.affected_heights > 0 ? 1 : 0.72}
                    {...svgTipAttrs(poolTooltip(r, data.blocks))}
                  >
                    {label}
                  </text>

                  {/* Observed height spans: gaps where this pool sent no templates stay empty. */}
                  {r.observedSpans.map((sp) => (
                    <line
                      key={`${sp.from}-${sp.to}`}
                      x1={x(sp.from - 0.35)}
                      x2={x(sp.to + 0.35)}
                      y1={cy}
                      y2={cy}
                      stroke="currentColor"
                      strokeOpacity={singleConn ? 0.12 : 0.24}
                      strokeWidth={singleConn ? 1.5 : 2.5}
                      strokeDasharray={singleConn ? "3 3" : undefined}
                      strokeLinecap="round"
                    />
                  ))}

                  {/* Disagreement marks, one per affected height */}
                  {r.events.map((ev) => {
                    const isSel = activeSelected?.pool === r.pool && activeSelected.event.height === ev.height;
                    return (
                      <g
                        key={ev.height}
                        className="cursor-pointer"
                        onClick={() => setSelected(isSel ? null : { pool: r.pool, event: ev })}
                        {...svgTipAttrs(eventTooltip(r.pool, ev, data.lag_threshold_ms))}
                      >
                        <EventGlyph x={x(ev.height)} y={cy} kind={ev.kind} timed={ev.timed} selected={isSel} />
                      </g>
                    );
                  })}

                  <text
                    x={innerW + 6}
                    y={cy}
                    dy="0.35em"
                    fontSize={11}
                    fill="currentColor"
                    opacity={r.affected_heights > 0 ? 0.95 : 0.55}
                    className="tabular-nums"
                    {...svgTipAttrs(poolTooltip(r, data.blocks))}
                  >
                    {shaped.anyDisagreements
                      ? r.affected_heights > 0
                        ? narrow
                          ? `${r.affected_heights}/${r.observed_heights}`
                          : `${r.affected_heights}/${r.observed_heights} · ${formatLag(r.max_lag_ms)}`
                        : singleConn
                          ? "1 conn"
                          : "0"
                      : `${r.timed_conns}${r.vpn_conns > 0 ? `+${r.vpn_conns}v` : ""}`}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>
      )}

      {activeSelected && (
        <div className="rounded border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium">
              {activeSelected.pool} · height{" "}
              <Link href={`/height/${activeSelected.event.height}`} className="underline hover:text-primary">
                {activeSelected.event.height.toLocaleString("en-US")}
              </Link>{" "}
              (conn {activeSelected.event.conns.join(", ")})
            </span>
            <button
              type="button"
              onClick={() => setSelected(null)}
              className="text-muted-foreground hover:text-foreground"
            >
              Close
            </button>
          </div>
          <p className="mt-1 text-muted-foreground">
            {activeSelected.event.kinds.map((k) => KIND_LABEL[k]).join("; ")} · {activeSelected.event.templates} fresh
            template{activeSelected.event.templates === 1 ? "" : "s"}
            {activeSelected.event.clean_jobs > 0 ? ` (${activeSelected.event.clean_jobs} clean_jobs)` : ""}
            {activeSelected.event.empty_only ? ", empty templates only" : ""} · lag{" "}
            {formatLagExact(activeSelected.event.max_lag_ms)}
          </p>
        </div>
      )}

      <p
        className="text-xs text-muted-foreground"
        {...tipAttrs(
          "Single-connection pools (dashed track) can only show same-connection reversions. Delayed copies are exact non-empty templates another timeable connection of the same pool had already received before the pool moved to the new tip. VPN connections are excluded from timing comparisons and never report a lag duration.",
        )}
      >
        Heights {data.from_height.toLocaleString("en-US")}–{data.to_height.toLocaleString("en-US")}:{" "}
        {data.coverage.pools_observed} pools observed ({data.coverage.multi_conn_pools} with 2+ timeable connections
        {data.coverage.single_conn_pools > 0 ? `, ${data.coverage.single_conn_pools} with 1` : ""}
        {data.coverage.pools_with_vpn > 0 ? `, ${data.coverage.pools_with_vpn} with untimed VPN` : ""})
        {shaped.hiddenQuiet > 0 ? ` · ${shaped.hiddenQuiet} quiet hidden` : ""}
        {filteredParts.length > 0 ? ` · filtered out: ${filteredParts.join(", ")}` : ""}.
      </p>
    </div>
  );
}
