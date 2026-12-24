"use client";

import React, { memo, useMemo } from "react";
import type { HeightDigest } from "@/lib/heightDigest";
import type { GroupColumn } from "@/lib/templateProviders";
import { SHARE_WINDOW, type FeedShare } from "@/lib/feedShares";
import { feedWeights, logX } from "@/lib/homeForks";
import { poolShareAt } from "@/lib/homeProviders";
import { bandSteps, blockTimeline, compactSpan, coverage, offChainFeeds, shortSpan, type TimelineRow } from "@/lib/blockPage";
import { useElementWidth } from "@/visuals/framework/useElementWidth";
import { InfoTip } from "@/components/TouchTooltip";
import { svgTipAttrs, tipAttrs } from "@/lib/touchTooltip";
import { usePerfGate } from "@/lib/perfReady";
import h from "./home/Home.module.css";
import b from "./BlockPage.module.css";

// The Block page's timeline (#478; mockup docs/design/redesign/block-simple.html, docs/methodology.md "The Block
// page"): from the earliest reliable feed's first template at this height to the block reaching our node, on a log
// axis like the Forks tile's. On top, the share of blocks building on the parent (the Forks tile's band); under it one
// row per feed: a hollow dot at its first template when that was empty, a soft bar while it sent only empty templates,
// a solid dot at its first template with transactions, then a faint line to the block. An orange diamond where a feed
// first received the block's transaction set. Exact times on hover.

const fmt = (n: number) => n.toLocaleString("en-US");
const BTC = "#f7931a";
const ROW = 15, Y = ROW / 2, BAND = 34;
const TICKS: [number, string][] = [[0, "0"], [1000, "1s"], [10_000, "10s"], [60_000, "1m"], [600_000, "10m"]];
const CLOCKS = "Collector receive times, not latency adjusted; the block's arrival is our node's clock (machines can differ by tens of ms).";

const at = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`);

function Lane({ r, X, blockMs, endMs }: { r: TimelineRow; X: (t: number) => number; blockMs: number | null; endMs: number }) {
  const end = blockMs ?? endMs;
  const out: React.ReactNode[] = [];
  for (const t of [1000, 10_000, 60_000, 600_000]) if (t < end) out.push(<line key={`g${t}`} x1={X(t)} x2={X(t)} y1={0} y2={ROW} className={b.grid} />);
  const x0 = X(r.firstMs);
  if (r.emptyFirst) {
    const x1 = X(r.withTxMs ?? end);
    out.push(
      <rect key="e" x={x0} y={Y - 3} width={Math.max(1, x1 - x0)} height={6} className={b.emptyBar}
        {...svgTipAttrs(`${r.feed}: empty templates only, ${at(r.firstMs)} to ${r.withTxMs !== null ? at(r.withTxMs) : "the block"}`)} />,
    );
  }
  if (r.withTxMs !== null) {
    out.push(
      <line key="l" x1={X(r.withTxMs)} x2={X(Math.max(end, r.withTxMs))} y1={Y} y2={Y} className={b.trail}
        {...svgTipAttrs(`${r.feed}: building with transactions from ${at(r.withTxMs)}${blockMs !== null ? " to the block" : ""}`)} />,
    );
  }
  if (r.emptyFirst) {
    out.push(<circle key="h" cx={x0} cy={Y} r={2.6} className={b.dotEmpty} {...svgTipAttrs(`${r.feed}: first template (empty) at ${at(r.firstMs)}`)} />);
  }
  if (r.withTxMs !== null) {
    out.push(<circle key="f" cx={X(r.withTxMs)} cy={Y} r={2.8} className={b.dotFull} {...svgTipAttrs(`${r.feed}: first template with transactions at ${at(r.withTxMs)}`)} />);
  }
  if (r.matchMs !== null) {
    const x = X(r.matchMs);
    out.push(
      <rect key="m" x={x - 3} y={Y - 3} width={6} height={6} transform={`rotate(45 ${x} ${Y})`} fill={BTC}
        {...svgTipAttrs(`${r.feed} first received the block's transaction set at ${at(r.matchMs)}${blockMs !== null ? `, ${shortSpan(blockMs - r.matchMs)} before the block reached us` : ""} (verified)`)} />,
    );
  }
  if (blockMs !== null) out.push(<rect key="b" x={X(blockMs)} y={-2} width={1.5} height={ROW + 4} className={b.blockLine} />);
  return <>{out}</>;
}

/** The time axis's labels under a chart on this axis (the timeline's, and the fork card's under it). */
export function TimeTicks({ W, X, end, endLabel }: { W: number; X: (t: number) => number; end: number; endLabel: string }) {
  return (
    <svg width={W} height={12} className={b.svg} aria-hidden="true">
      {TICKS.filter(([t]) => t < end && X(end) - X(t) > endLabel.length * 6.2 + 14).map(([t, l]) => (
        <text key={l} x={X(t)} y={10} textAnchor={t ? "middle" : "start"} className={b.tick}>{l}</text>
      ))}
      <text x={X(end)} y={10} textAnchor="end" className={b.tickEnd}>{endLabel}</text>
    </svg>
  );
}

/** Faint gridlines at the axis's ticks, under `end`, `h` px tall. */
export function GridLines({ X, end, h }: { X: (t: number) => number; end: number; h: number }) {
  return <>{TICKS.filter(([t]) => t > 0 && t < end).map(([t]) => <line key={t} x1={X(t)} x2={X(t)} y1={0} y2={h} className={b.grid} />)}</>;
}

interface Props {
  height: number;
  digest: HeightDigest | null;
  error: string | null;
  /** When the timeline's zero was received (ms since the epoch); null: unknown (the block and match aren't placed). */
  zeroMs: number | null;
  byFeed: ReadonlyMap<string, FeedShare> | null;
  columns: readonly GroupColumn[] | null;
}

function BlockTimeline({ height, digest, error, zeroMs, byFeed, columns }: Props) {
  const { ref, width } = useElementWidth<HTMLDivElement>(0);
  const tl = useMemo(() => (digest ? blockTimeline(digest, zeroMs) : null), [digest, zeroMs]);
  // the band: each feed weighs its paid pool's share of blocks in this height's epoch (the last 2,016 blocks where the
  // providers' column can't say), split over that pool's feeds here (lib/homeForks.ts feedWeights, as the Forks tile)
  const steps = useMemo(() => {
    if (!tl || !digest) return [];
    const recent = new Map<string, number>();
    for (const f of byFeed?.values() ?? []) if (f.pool && f.blocks !== null) recent.set(f.pool, (f.blocks / SHARE_WINDOW) * 100);
    const share = (pool: string) => (columns ? poolShareAt(columns, height, pool) : null) ?? recent.get(pool) ?? null;
    const skip = offChainFeeds(digest);
    const w = feedWeights(tl.rows.filter(r => !skip.has(r.feed)).map(r => r.feed), f => byFeed?.get(f)?.pool ?? null, share);
    return bandSteps(tl.rows, w, tl.blockMs ?? tl.endMs, skip);
  }, [tl, digest, byFeed, columns, height]);

  const W = Math.max(0, width - 6);
  const timelineSettled = (digest !== null || error !== null) && (!tl || tl.rows.length === 0 || W > 0);
  usePerfGate("block-timeline", timelineSettled);
  const X = tl ? logX(tl.endMs, W) : () => 0;
  const end = tl ? tl.blockMs ?? tl.endMs : 0;
  const endLabel = tl?.blockMs != null ? `${fmt(height)} · ${compactSpan(tl.blockMs)}` : tl ? "no block arrival" : "";
  const savedSeen = digest?.block?.seen_via === null && tl?.blockMs != null;
  const clockNote = savedSeen
    ? `${CLOCKS} Before 18 Nov 2026, block arrival was stamped when processed and saved (~1 s after arrival).`
    : CLOCKS;
  const cov = digest ? coverage(digest) : null;
  const notes: string[] = [];
  if (tl?.midHeight.length) notes.push(`not placed (connected mid-height): ${tl.midHeight.join(", ")}`);
  if (tl?.untimed.length) notes.push(`no receive time (VPN only): ${tl.untimed.join(", ")}`);
  if (cov?.absent.length) notes.push(`no template from ${cov.absent.map(a => a.feed).join(", ")}`);

  return (
    <section className={`${h.card} ${b.timeline}`} aria-label={`Templates over ${fmt(height)}`}>
      <div className={h.cardHead}>
        <h2>Templates over {fmt(height)}</h2>
        <InfoTip text={clockNote} className={`${h.dim} ${b.small} ${b.wideOnly}`}>from the first template to the block</InfoTip>
        <InfoTip iconOnly label="About timeline clocks" text={clockNote} className="sm:hidden" />
      </div>
      <div className={b.tl}>
        <div className={b.rows}>
          <div className={b.bandLabel}>
            <InfoTip text="Each feed weighs the share of blocks of the pool its templates pay, split over that pool's feeds here (modelled: share of blocks stands in for hashrate). Solid: building with transactions; dim: on an empty template.">
              share of blocks<br />building on it
            </InfoTip>
          </div>
          <div ref={ref}>
            {tl && W > 0 && tl.rows.length > 0 && (
              <svg width={W} height={BAND} shapeRendering="crispEdges" className={b.svg} role="img"
                aria-label={`Share of blocks building on ${fmt(height - 1)} over time`}>
                {steps.map((st, i) => {
                  const t1 = i + 1 < steps.length ? steps[i + 1].t : end;
                  const x0 = X(st.t), wd = Math.max(0.5, X(t1) - x0), k = (BAND - 2) / 100;
                  return (
                    <g key={i} {...svgTipAttrs(`${at(st.t)}: ${st.full.toFixed(1)}% of blocks building with transactions, ${st.empty.toFixed(1)}% on an empty template`)}>
                      <rect x={x0} y={BAND - st.full * k} width={wd} height={st.full * k} fill={BTC} />
                      <rect x={x0} y={BAND - (st.full + st.empty) * k} width={wd} height={st.empty * k} fill={BTC} opacity={0.35} />
                    </g>
                  );
                })}
                <line x1={0} x2={X(end)} y1={BAND - 0.5} y2={BAND - 0.5} className={b.base} />
                {tl.blockMs !== null && <rect x={X(tl.blockMs)} y={-4} width={1.5} height={BAND + 4} className={b.blockLine} />}
              </svg>
            )}
          </div>
          <div />
        </div>
        <div className={b.bandSep} aria-hidden="true" />
        {!tl && <p className={h.note}>{error ?? "Loading…"}</p>}
        {tl && tl.rows.length === 0 && (
          <p className={h.note}>{tl.midHeight.length ? "Every feed's collector may have connected after this height started, so no first template can be placed." : "No templates were collected for this height."}</p>
        )}
        {tl && tl.rows.length > 0 && (
          <div className={b.rows}>
            {tl.rows.map(r => (
              <React.Fragment key={r.feed}>
                <div className={b.name} {...tipAttrs(r.feed)}>{r.feed}</div>
                <div>{W > 0 && <svg width={W} height={ROW} className={b.svg}><Lane r={r} X={X} blockMs={tl.blockMs} endMs={tl.endMs} /></svg>}</div>
                <div className={b.val} {...tipAttrs("first template, after the earliest feed's")}>{shortSpan(r.firstMs)}</div>
              </React.Fragment>
            ))}
          </div>
        )}
        {tl && W > 0 && tl.rows.length > 0 && (
          <>
            <div className={b.rows} style={{ marginTop: 6 }}>
              <div />
              <TimeTicks W={W} X={X} end={end} endLabel={endLabel} />
              <div />
            </div>
            <div className={b.tlLegend} aria-hidden="true">
              <span><svg width="8" height="8" viewBox="0 0 8 8"><circle cx="4" cy="4" r="2.6" className={b.dotEmpty} /></svg> first (empty)</span>
              <span><svg width="8" height="8" viewBox="0 0 8 8"><circle cx="4" cy="4" r="2.8" className={b.dotFull} /></svg> first with tx</span>
              <span><svg width="9" height="9" viewBox="0 0 9 9"><rect x="1.5" y="1.5" width="6" height="6" transform="rotate(45 4.5 4.5)" fill={BTC} /></svg> block&apos;s template</span>
            </div>
          </>
        )}
        {notes.length > 0 && (
          <p className={b.tlNote} {...tipAttrs(cov ? `${cov.feeds} feeds sent templates for this height, ${cov.reliable} also at the one before. A gap in our collection looks the same as a feed that sent nothing.` : undefined)}>
            {notes.join(" · ")}
          </p>
        )}
      </div>
    </section>
  );
}

export default memo(BlockTimeline);
