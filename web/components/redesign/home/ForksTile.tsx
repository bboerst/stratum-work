"use client";

import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useForkLanes, useForksSummary, type ForkLanesData } from "@/visuals/framework/data";
import type { GroupColumn } from "@/lib/templateProviders";
import { SHARE_WINDOW, type FeedShare } from "@/lib/feedShares";
import { agoText, feedWeights, forkView, logX, tileHeights, type ForkView, type Mix, type TileEpisode } from "@/lib/homeForks";
import { poolShareAt } from "@/lib/homeProviders";
import { useElementWidth } from "@/visuals/framework/useElementWidth";
import s from "./Home.module.css";

// The Forks tile on the redesign's Home (#478): the newest fork episodes, each a timeline of how much of the hashrate
// (as share of blocks) built on each competing block, from the first template to the next block (lib/homeForks.ts).
// The winner (our active chain's block) grows up from the centre line in Bitcoin orange, the other block down.

const fmt = (n: number) => n.toLocaleString("en-US");
const BTC = "#f7931a";
const H = 40, MID = H / 2, K = (MID - 1) / 100;
/** At most this many heights are read; the tile shows as many as fit. */
const MAX_ROWS = 20;
const TICKS: [number, string][] = [[0, "0"], [1000, "1s"], [10_000, "10s"], [60_000, "1m"], [600_000, "10m"]];

const OTHER_LABEL: Record<string, string> = {
  invalid_parent: "invalid parent", never_appeared: "never appeared", bitcoin_block: "unknown block",
  invalid_coinbase: "invalid coinbase", undetermined: "undetermined",
};
const otherColour = (kind: string) => (kind === "invalid_parent" || kind === "invalid_coinbase" ? "var(--sw-bad)" : kind === "stale" ? "var(--sw-muted)" : "var(--sw-dim)");
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const sum = (m: Mix) => m[0] + m[1] + m[2];
const how = (firstWork: boolean) => (firstWork ? "first template on it (our node's arrival not recorded)" : "reached our node");

function ForkSvg({ v, w, max }: { v: ForkView; w: number; max: number }) {
  const X = logX(max, w - 8);
  const lc = otherColour(v.other.kind);
  const pid = `fk${v.height}`;
  const winName = v.winner.name ?? "the winning block";
  const out: React.ReactNode[] = [];
  for (const t of [1000, 10_000, 60_000, 600_000]) if (t < v.end) out.push(<line key={`g${t}`} x1={X(t)} x2={X(t)} y1={0} y2={H} className={s.grid} />);
  v.steps.forEach((st, i) => {
    const t1 = i + 1 < v.steps.length ? v.steps[i + 1].t : v.end;
    const x0 = X(st.t), wd = Math.max(0.5, X(t1) - x0);
    const inv = st.win[2] + st.other[2];
    const tip = `${secs(st.t)}: ${sum(st.win).toFixed(1)}% of blocks building on ${winName}, ${sum(st.other).toFixed(1)}% on the other${inv ? ` (${inv.toFixed(1)}% invalid work)` : ""}`;
    const [wf, we, wi] = st.win, [of, oe, oi] = st.other;
    out.push(
      <g key={`s${i}`}>
        <title>{tip}</title>
        <rect x={x0} y={MID - wf * K} width={wd} height={wf * K} fill={BTC} />
        <rect x={x0} y={MID - (wf + we) * K} width={wd} height={we * K} fill={`url(#${pid}w)`} />
        <rect x={x0} y={MID - (wf + we + wi) * K} width={wd} height={wi * K} style={{ fill: "var(--sw-bad)" }} />
        <rect x={x0} y={MID} width={wd} height={of * K} style={{ fill: lc }} />
        <rect x={x0} y={MID + of * K} width={wd} height={oe * K} fill={`url(#${pid}o)`} />
        <rect x={x0} y={MID + (of + oe) * K} width={wd} height={oi * K} style={{ fill: "var(--sw-bad)" }} />
      </g>,
    );
  });
  out.push(<line key="mid" x1={0} x2={X(v.end)} y1={MID} y2={MID} className={s.midLine} />);
  const nx = X(v.end);
  // the two competing blocks with a block record: a bracket line on their own half where each arrived
  ([["win", v.winner], ["other", v.other]] as const).forEach(([side, b]) => {
    if (!b.arrival || !b.hash || (side === "other" && !v.other.recorded)) return;
    const x = X(b.arrival.t), up = side === "win";
    const label = `${b.name ?? "?"}'s block …${b.hash.slice(-6)}: ${how(b.arrival.firstWork)} at ${secs(b.arrival.t)}`;
    if (!(up && Math.abs(x - nx) < 50)) {
      out.push(<text key={`l${side}`} x={Math.max(x, 22)} y={up ? -5 : H + 11} textAnchor="middle" className={s.chartDim}>…{b.hash.slice(-6)}</text>);
    }
    out.push(
      <g key={`m${side}`}>
        <title>{label}</title>
        <rect x={x} y={up ? 0 : MID} width={1} height={MID} style={{ fill: "var(--sw-text-2)" }} />
        <rect x={x - 2} y={up ? 0 : H - 1} width={5} height={1} style={{ fill: "var(--sw-text-2)" }} />
        <rect x={x - 3} y={up ? 0 : MID} width={7} height={MID} fill="transparent" />
      </g>,
    );
  });
  // the next block: a full-height line where it arrived, its height and pool stacked above it
  const lx = Math.min(Math.max(nx, 22), w - 30);
  out.push(
    <g key="next">
      <title>{`${fmt(v.height)} found by ${v.next.name ?? "an unidentified pool"}: ${v.next.arrival ? `${how(v.next.arrival.firstWork)} at ${secs(v.next.arrival.t)}` : `first template after it at ${secs(v.end)}`}`}</title>
      <text x={lx} y={-17} textAnchor="middle" className={s.nextH}>{fmt(v.height)}</text>
      <text x={lx} y={-6} textAnchor="middle" className={s.nextP}>{v.next.name ?? "?"}</text>
      <rect x={nx} y={-3} width={1.5} height={H + 6} style={{ fill: "var(--sw-text)" }} />
    </g>,
  );
  return (
    <svg width={w} height={H} shapeRendering="crispEdges" className={s.forkSvg}>
      <defs>
        <pattern id={`${pid}w`} width="3" height="3" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="1.2" height="3" fill={BTC} /></pattern>
        <pattern id={`${pid}o`} width="3" height="3" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="1.2" height="3" style={{ fill: lc }} /></pattern>
      </defs>
      {out}
    </svg>
  );
}

function ForkRow({ v, w, max, now }: { v: ForkView; w: number; max: number; now: number }) {
  const lc = otherColour(v.other.kind);
  const kindWord = OTHER_LABEL[v.other.kind];
  const red = v.other.kind === "invalid_parent" || v.other.kind === "invalid_coinbase";
  return (
    <div className={s.fk}>
      <div className={s.fh}><Link href={`/height/${v.height}`} title={`templates for ${fmt(v.height)} on more than one parent`}><b>{fmt(v.height - 1)}</b></Link>{v.firstMs !== null && <span className={s.dim}>{agoText(v.firstMs, now)} ago</span>}</div>
      <div className={s.fb}>
        <div className={s.fn}>
          <div className={s.fnWin} title="the block that stayed in the chain"><i style={{ background: BTC }} />{v.winner.name ?? "?"}</div>
          <div className={s.fnOther} style={red ? { color: "var(--sw-bad)" } : undefined}
            title={v.other.hash ? `the other parent: ${v.other.hash}` : "no other block: the invalid work built on the winner"}>
            <i style={{ background: lc }} />
            {v.other.kind === "stale" ? v.other.name ?? "?" : kindWord}
            {v.other.hash && !v.other.recorded && <span className={s.hs}>{v.other.hash}</span>}
          </div>
        </div>
        <div className={s.fs}>{w > 0 && <ForkSvg v={v} w={w} max={max} />}</div>
        <div className={s.fc} title="share of blocks building on each block just before the first feed moved on to the next height">
          <div>{Math.round(v.endShares[0])}%</div>
          <div>{Math.round(v.endShares[1])}%</div>
        </div>
      </div>
    </div>
  );
}

interface Props {
  columns: readonly GroupColumn[] | null;
  byFeed: ReadonlyMap<string, FeedShare> | null;
  /** The left column, whose height this tile matches (wide screens). */
  matchRef: React.RefObject<HTMLElement | null>;
}

function ForksTile({ columns, byFeed, matchRef }: Props) {
  const { summary, loaded, load } = useForksSummary("6e");
  const episodes = useMemo(() => {
    const wide = loaded["26e"]?.episodes;
    return (wide ?? summary?.episodes ?? []) as TileEpisode[];
  }, [summary, loaded]);
  const rows = useMemo(() => tileHeights(episodes).slice(0, MAX_ROWS), [episodes]);
  // fewer recent forks than the tile holds: read the longer range (once)
  useEffect(() => {
    if (summary?.episodes && !loaded["26e"] && tileHeights(summary.episodes as TileEpisode[]).length < MAX_ROWS) load("26e");
  }, [summary, loaded, load]);
  const heights = useMemo(() => (rows.length ? rows.map(r => r.height) : null), [rows]);
  const lanes = useForkLanes(heights);
  const views = useMemo(() => {
    if (!lanes) return null;
    const payer = (f: string) => byFeed?.get(f)?.pool ?? null;
    // a pool's share in the fork's epoch; where the columns can't say, its share of the last 2,016 blocks
    const recent = new Map<string, number>();
    for (const f of byFeed?.values() ?? []) if (f.pool && f.blocks !== null) recent.set(f.pool, (f.blocks / SHARE_WINDOW) * 100);
    return rows.flatMap(r => {
      const l: ForkLanesData | null | undefined = lanes.get(r.height);
      if (!l) return [];
      const share = (pool: string) => (columns ? poolShareAt(columns, r.height - 1, pool) : null) ?? recent.get(pool) ?? null;
      return [forkView(r.episodes, l, feedWeights(l.lanes.map(x => x.pool), payer, share))];
    });
  }, [rows, lanes, byFeed, columns]);
  const max = useMemo(() => Math.max(600_000, ...(views ?? []).map(v => v.end)), [views]);
  const [now] = useState(() => Date.now());
  const { ref: axisRef, width: axisWidth } = useElementWidth<HTMLDivElement>(0);

  // as tall as the left column; the rows that don't fit are hidden
  const card = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = card.current, box = list.current, left = matchRef.current;
    if (!el || !box || !left) return;
    const fit = () => {
      const single = window.matchMedia("(max-width: 1000px)").matches;
      el.style.height = single ? "" : `${left.offsetHeight}px`;
      const kids = [...box.children] as HTMLElement[];
      kids.forEach(k => { k.style.display = ""; });
      if (single) { kids.forEach((k, i) => { k.style.display = i < 4 ? "" : "none"; }); return; }
      const bottom = box.getBoundingClientRect().bottom;
      for (const k of kids) if (k.getBoundingClientRect().bottom > bottom + 1) k.style.display = "none";
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(left);
    window.addEventListener("resize", fit);
    return () => { ro.disconnect(); window.removeEventListener("resize", fit); };
  }, [matchRef, views, axisWidth]);

  const X = logX(max, Math.max(0, axisWidth - 8));
  return (
    <section className={`${s.card} ${s.forks}`} ref={card} aria-label="Forks">
      <div className={s.cardHead}>
        <h2>Forks</h2>
        <Link href="/forks" className={s.more} title="Forks">›</Link>
      </div>
      <div className={s.fks} ref={list}>
        {views?.map(v => <ForkRow key={v.height} v={v} w={axisWidth} max={max} now={now} />)}
        {!views && <p className={s.note}>{summary?.error ?? "Loading forks…"}</p>}
        {views && views.length === 0 && <p className={s.note}>No forks in the last 26 difficulty epochs.</p>}
      </div>
      <div className={s.fax}>
        <div ref={axisRef}>
          {axisWidth > 0 && (
            <svg width={axisWidth} height={12} className={s.forkSvg} aria-hidden="true">
              {TICKS.filter(([t]) => t <= max).map(([t, l]) => <text key={l} x={X(t)} y={10} textAnchor={t ? "middle" : "start"} className={s.chartDim}>{l}</text>)}
            </svg>
          )}
        </div>
      </div>
      <Link href="/forks" className={s.viewMore}>View more ›</Link>
    </section>
  );
}

export default memo(ForksTile);
