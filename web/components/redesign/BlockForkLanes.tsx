"use client";

import React, { memo, useMemo } from "react";
import Link from "next/link";
import type { HeightDigest } from "@/lib/heightDigest";
import { blockTimeline, compactSpan, shortSpan } from "@/lib/blockPage";
import { blockForkView, placeLabels, type ForkColour, type ForkMark, type ForkSeg } from "@/lib/blockFork";
import { creditText } from "@/lib/creditWords";
import { roleTitle } from "@/lib/forksPage";
import { logX } from "@/lib/homeForks";
import { useForkLanes } from "@/visuals/framework/data";
import { useElementWidth } from "@/visuals/framework/useElementWidth";
import { GridLines, TimeTicks } from "./BlockTimeline";
import { InfoTip } from "@/components/TouchTooltip";
import { svgTipAttrs, tipAttrs } from "@/lib/touchTooltip";
import { usePerfGate } from "@/lib/perfReady";
import h from "./home/Home.module.css";
import b from "./BlockPage.module.css";

// The Block page's "Templates on more than one parent" card (#478; docs/methodology.md, "The Block page"): one row per
// feed that worked at the height, its runs coloured by the parent they built on, on the timeline's axis above it (its
// zero and end, log scale). An empty template's run is soft, one with transactions solid. Lines where the competing
// blocks at height - 1 and the next block reached us. Shaping in lib/blockFork.ts.

const fmt = (n: number) => n.toLocaleString("en-US");
const BTC = "#f7931a";
const ROW = 15, BAR = 11, TOP = 28;
const EMPTY_OPACITY = 0.35;

const COLOUR: Record<ForkColour, string> = {
  active: BTC, stale: "var(--sw-muted)", invalid: "var(--sw-bad)", unknown: "var(--sw-dim)", previous: "var(--sw-line-2)",
};
const WORD: Record<ForkColour, string> = {
  active: "active chain's block", stale: "stale block", invalid: "invalid", unknown: "unknown parent", previous: "the block before",
};
const at = (ms: number) => `+${shortSpan(ms)}`;

function segTitle(feed: string, s: ForkSeg, height: number): string {
  const what = s.empty ? "empty templates (no transactions)" : "templates with transactions";
  return `${feed}: ${what}${s.invalid ? ", invalid work" : ""} on ${roleTitle(s.role, height)}, ${at(s.from)} to ${at(s.to)}`;
}

function markTitle(m: ForkMark): string {
  const whose = m.next ? `the next block, ${fmt(m.height)}` : `${m.best ? "the active chain's" : "a stale"} block ${fmt(m.height)}`;
  const how = m.firstWork ? "no arrival recorded; first built on by our feeds" : "reached our node";
  const built = !m.next ? creditText(m.credit) : null;
  return `${whose}${m.miner ? `, mined by ${m.miner}` : ""}${built ? `, template: ${built.text}` : ""}: ${how} ${m.before ? "before the first template" : `at ${at(m.t)}`}`;
}

function BlockForkLanes({ height, digest, zeroMs, forksHref }: {
  height: number; digest: HeightDigest; zeroMs: number | null; forksHref: string | null;
}) {
  const heights = useMemo(() => [height], [height]);
  const got = useForkLanes(heights);
  const lanes = got?.get(height) ?? null;
  const { ref, width } = useElementWidth<HTMLDivElement>(0);
  // the timeline's axis: its zero and end where it has them, else the runs' own
  const tl = useMemo(() => blockTimeline(digest, zeroMs), [digest, zeroMs]);
  const view = useMemo(() => {
    if (!lanes) return null;
    const own = zeroMs === null;
    const runsEnd = Math.max(1, ...lanes.lanes.map(l => l.end));
    return { v: blockForkView(lanes, zeroMs, own ? runsEnd : tl.endMs), end: own ? runsEnd : tl.blockMs ?? tl.endMs, axisEnd: own ? runsEnd : tl.endMs };
  }, [lanes, zeroMs, tl]);

  const W = Math.max(0, width - 6);
  const X = view ? logX(view.axisEnd, W) : () => 0;
  const rows = view?.v.rows ?? [];
  usePerfGate("block-fork-lanes", got !== null && (!view || rows.length === 0 || W > 0));
  const marks = view?.v.marks ?? [];
  const labels = placeLabels(marks.map(m => ({ x: X(m.t), w: m.label.length * 5.6 + 8, next: m.next })), W);
  const endLabel = zeroMs !== null && tl.blockMs !== null ? `${fmt(height)} · ${compactSpan(tl.blockMs)}` : view ? compactSpan(view.end) : "";
  const H = TOP + rows.length * ROW;
  const raceBlocks = useMemo(() => {
    if (!lanes) return [];
    return lanes.blocks
      .filter(bk => bk.height === height - 1 && bk.credit)
      .sort((a, x) => Number(x.best) - Number(a.best));
  }, [lanes, height]);

  return (
    <section className={`${h.card} ${b.findings}`} aria-label={`Templates on more than one parent at ${fmt(height)}`}>
      <div className={h.cardHead}>
        <h2>Templates on more than one parent</h2>
        {forksHref && <Link href={forksHref} className={h.more} title="This height on Forks">›</Link>}
      </div>
      {view && rows.length > 0 && (
        <div className={b.forkKey}>
          {view.v.colours.map(c => <span key={c}><i style={{ background: COLOUR[c] }} />{WORD[c]}</span>)}
          {view.v.anyEmpty && (
            <InfoTip text="A run of empty templates (the coinbase alone) is drawn soft in its parent's colour; with transactions, solid">
              <i style={{ background: BTC, opacity: EMPTY_OPACITY }} />empty (soft)
            </InfoTip>
          )}
        </div>
      )}
      {raceBlocks.length > 0 && (
        <div className={b.forkBuilders}>
          <span className={h.dim}>competing at {fmt(height - 1)}:</span>
          {raceBlocks.map(bk => {
            const ct = creditText(bk.credit);
            if (!ct) return null;
            return (
              <InfoTip key={bk.hash} text={ct.title} className={b.forkBuilderItem}>
                <i style={{ background: bk.best ? BTC : COLOUR.stale }} />
                <span>{bk.miner ?? "unidentified"}</span>
                <span className={h.dim}>· template: {ct.text}</span>
              </InfoTip>
            );
          })}
        </div>
      )}
      <div className={b.tl}>
        {!got && <p className={h.note}>Loading the height&apos;s work…</p>}
        {got && !lanes && <p className={h.note}>This height&apos;s work isn&apos;t available.</p>}
        {view && rows.length === 0 && <p className={h.note}>No runs to draw at this height.</p>}
        <div className={b.rows} style={{ alignItems: "start" }}>
          <div style={{ paddingTop: TOP }}>
            {rows.map(r => <div key={r.feed} className={b.name} {...tipAttrs(r.feed)}>{r.feed}</div>)}
          </div>
          <div ref={ref}>
            {view && W > 0 && rows.length > 0 && (
              <svg width={W} height={H} className={b.svg} role="img"
                aria-label={`Each feed's templates at ${fmt(height)} over time, coloured by the parent they built on`}>
                <g transform={`translate(0 ${TOP})`}><GridLines X={X} end={view.end} h={rows.length * ROW} /></g>
                {rows.map((r, i) => (
                  <g key={r.feed}>
                    {r.segs.map((s, j) => {
                      const xa = X(s.from), wd = Math.max(1.5, X(s.to) - xa);
                      return (
                        <rect key={j} x={xa} y={TOP + i * ROW + (ROW - BAR) / 2} width={wd} height={BAR}
                          fill={COLOUR[s.colour]} fillOpacity={s.empty ? EMPTY_OPACITY : 1}
                          {...svgTipAttrs(segTitle(r.feed, s, height))} />
                      );
                    })}
                  </g>
                ))}
                {marks.map((m, i) => {
                  const x = X(m.t), { line, left } = labels[i];
                  const y0 = line === 0 ? 2 : line === 1 ? 14 : TOP - 4;
                  return (
                    <g key={`${m.height}${i}`} {...svgTipAttrs(markTitle(m))}>
                      {m.next
                        ? <rect x={x} y={y0} width={1.5} height={H - y0} className={b.blockLine} />
                        : <line x1={x + 0.5} x2={x + 0.5} y1={y0} y2={H} className={b.forkMark} />}
                      {line >= 0 && (
                        <text x={x + (left ? -4 : 4)} y={line === 0 ? 10 : 22} textAnchor={left ? "end" : "start"}
                          className={m.next ? b.tickEnd : b.tick}>{m.label}</text>
                      )}
                    </g>
                  );
                })}
              </svg>
            )}
          </div>
          <div />
        </div>
        {view && W > 0 && rows.length > 0 && (
          <div className={b.rows} style={{ marginTop: 6 }}>
            <div />
            <TimeTicks W={W} X={X} end={view.end} endLabel={endLabel} />
            <div />
          </div>
        )}
      </div>
    </section>
  );
}

export default memo(BlockForkLanes);
