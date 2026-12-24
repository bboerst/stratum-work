"use client";

import React, { useMemo } from "react";
import * as d3 from "d3";
import type { SettingsOf, VisualProps } from "../framework/types";
import { useConnections } from "../framework/data";
import { poolColor } from "../framework/poolColors";
import { VisualMessage } from "../framework/VisualFrame";
import { END_LABELS, hostLabel, poolRows, retransPer1k, type PoolRow, type Sort } from "./selectors";
import type { connectionsSettings } from "./settings";
import type { Ends } from "@/lib/connections";
import { InfoTip } from "@/components/TouchTooltip";
import { svgTipAttrs, tipAttrs } from "@/lib/touchTooltip";

type Settings = SettingsOf<typeof connectionsSettings>;

const STRIP_W = 120;
const STRIP_H = 18;
/** Round-trip axis, log scale: 0.5 ms (same building) to 400 ms (the other side of the world). */
const rttX = d3.scaleLog().domain([0.5, 400]).range([4, STRIP_W - 4]).clamp(true);
const SITE_COLORS = d3.schemeSet2;
const WSCALE_COLORS = d3.schemeTableau10;

const fmtMs = (v: number | null) => (v === null ? "–" : v < 10 ? `${v.toFixed(1)} ms` : `${Math.round(v)} ms`);

function RttStrip({ row, sites }: { row: PoolRow; sites: string[] }) {
  return (
    <svg width={STRIP_W} height={STRIP_H} className="text-foreground" role="img">
      <desc>{`${row.pool}: minimum round trip ${row.rtts.map(r => `from ${r.site} ${fmtMs(r.min)}`).join(", ")}`}</desc>
      <line x1={4} x2={STRIP_W - 4} y1={STRIP_H / 2} y2={STRIP_H / 2} stroke="currentColor" strokeOpacity={0.15} />
      {[1, 10, 100].map(t => (
        <line key={t} x1={rttX(t)} x2={rttX(t)} y1={STRIP_H / 2 - 3} y2={STRIP_H / 2 + 3} stroke="currentColor" strokeOpacity={0.3} />
      ))}
      {row.rtts.map(r => r.min === null ? null : (
        <circle key={r.site} cx={rttX(r.min)} cy={STRIP_H / 2} r={4.5} fill={SITE_COLORS[sites.indexOf(r.site) % SITE_COLORS.length]}
          fillOpacity={0.85} stroke="var(--background, white)" strokeWidth={1}
          {...svgTipAttrs(`From ${r.site}: minimum ${fmtMs(r.min)}, median ${fmtMs(r.p50)}, jitter (RTT variance) ${fmtMs(r.jitter)}`)} />
      ))}
    </svg>
  );
}

function endsText(e: Ends): string {
  return (Object.keys(END_LABELS) as (keyof Ends)[]).filter(k => e[k] > 0).map(k => `${e[k]} ${END_LABELS[k]}`).join(", ");
}

function feedHover(row: PoolRow): string {
  return row.feeds.map(f => {
    const parts = [`${f.site} ${f.replica}: ${hostLabel(f.owner)}${f.owner.asn !== null ? ` (AS${f.owner.asn})` : ""}`,
      `window scale ${f.peer_wscale ?? "–"}, RTT min ${fmtMs(f.rtt_ms_min)}, connect ${fmtMs(f.connect_ms_p50)}`,
      `${f.connections} connection${f.connections === 1 ? "" : "s"}, ${f.addresses} address${f.addresses === 1 ? "" : "es"}`];
    const ended = endsText(f.ends);
    if (ended) parts.push(`ended: ${ended}`);
    if (f.retrans > 0) parts.push(`${f.retrans} retransmitted of ${f.segs_out} segments sent`);
    return parts.join("; ");
  }).join("\n");
}

export default function Connections({ settings }: VisualProps<typeof connectionsSettings>) {
  const s = settings as Settings;
  const { data, loading, error } = useConnections(Number(s.window));
  const shaped = useMemo(() => (data ? poolRows(data, s.sort as Sort) : null), [data, s.sort]);

  if (loading) return <VisualMessage>Loading connections…</VisualMessage>;
  if (!data || !shaped || shaped.rows.length === 0) return <VisualMessage>{error ?? "No connections recorded yet."}</VisualMessage>;

  const { rows, sites, show } = shaped;
  const th = "px-1.5 py-1 text-left font-normal text-muted-foreground whitespace-nowrap";
  const td = "px-1.5 py-1 align-middle whitespace-nowrap";
  return (
    <div className="w-full">
      <div className="relative">
        <div className="overflow-x-auto">
          <table className="w-full text-sm tabular-nums">
            <thead>
              <tr className="border-b border-border">
                <th className={th}>Pool</th>
                <th className={th}>Host</th>
                {show.wscale && (
                  <th className={th}>
                    <InfoTip text="The TCP window scale the pool's side announced: set by its server's (or front end's) operating system and buffers">
                      Window scale
                    </InfoTip>
                  </th>
                )}
                <th className={th}>
                  <InfoTip text={`Minimum round trip from each collection site (${sites.join(", ")}), log scale; ticks at 1, 10 and 100 ms`}>
                    Round trip <span className="text-[10px] opacity-75">(1–100 ms)</span>
                  </InfoTip>
                  <span className="ml-2 inline-flex gap-2 align-middle">
                    {sites.map((site, i) => (
                      <span key={site} className="inline-flex items-center gap-1 text-xs">
                        <svg width={8} height={8} role="img"><desc>{`${site} colour`}</desc><circle cx={4} cy={4} r={4} fill={SITE_COLORS[i % SITE_COLORS.length]} /></svg>
                        {site}
                      </span>
                    ))}
                  </span>
                </th>
                {show.shared && <th className={th}><InfoTip text="Other pools whose feeds reached one of the same addresses">Same address as</InfoTip></th>}
                {show.ended && <th className={th}><InfoTip text="Connections that ended in the window, other than our own restarts">Ended</InfoTip></th>}
                {show.retrans && <th className={th}><InfoTip text="Retransmitted segments per 1,000 sent">Retrans / 1k</InfoTip></th>}
              </tr>
            </thead>
            <tbody>
              {rows.map(r => {
                const rt = retransPer1k(r);
                return (
                  <tr key={r.pool} className="border-b border-border/40">
                    <td className={td} {...tipAttrs(feedHover(r))}>
                      <span className="mr-2 inline-block h-2 w-2 rounded-full align-middle" style={{ background: poolColor(r.pool) }} />
                      {r.pool}
                    </td>
                    <td className={td} {...tipAttrs(r.addresses > 1 ? `Its feeds reached ${r.addresses} different addresses` : undefined)}>
                      {r.hosts.join(" · ")}
                    </td>
                    {show.wscale && (
                      <td className={td}>
                        {r.wscales.map(w => (
                          <span key={w} className="mr-2 inline-flex items-center gap-1 text-xs">
                            <svg width={8} height={8} role="img"><desc>{`window scale ${w} colour`}</desc>
                              <rect width={8} height={8} fill={WSCALE_COLORS[w % WSCALE_COLORS.length]} /></svg>
                            {w}
                          </span>
                        ))}
                      </td>
                    )}
                    <td className={td}><RttStrip row={r} sites={sites} /></td>
                    {show.shared && <td className={td}>{r.shared_with.join(", ")}</td>}
                    {show.ended && <td className={td} {...tipAttrs(endsText(r.ends) || undefined)}>{r.ended > 0 ? `${r.ended} of ${r.connections}` : ""}</td>}
                    {show.retrans && <td className={td}>{rt !== null && r.retrans > 0 ? rt.toFixed(1) : ""}</td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-linear-to-l from-card to-transparent md:hidden" aria-hidden="true" />
      </div>
      <p className="mt-2 text-xs text-muted-foreground"
        {...tipAttrs("Feeds collecting through a VPN or a relay: the TCP connection we hold is to the tunnel or the miner, not the pool")}>
        Heights {data.from_height.toLocaleString("en-US")}–{data.to_height.toLocaleString("en-US")}: {data.feeds.length} feeds
        {data.not_measured > 0 ? `, ${data.not_measured} not measured` : ""}.
      </p>
    </div>
  );
}
