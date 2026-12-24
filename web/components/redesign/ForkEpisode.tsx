"use client";

import React, { memo, useMemo, useState } from "react";
import Link from "next/link";
import { useForkLanes } from "@/visuals/framework/data";
import type { GroupColumn } from "@/lib/templateProviders";
import type { FeedShare } from "@/lib/feedShares";
import { creditText } from "@/lib/creditWords";
import { agoText, axisMax, clampLabel, forkViews, logX, type ForkView, type HeightRow, type Mix } from "@/lib/homeForks";
import { boxesPath, indexAt, type Box } from "@/lib/svgBands";
import s from "./home/Home.module.css";

// One fork episode as the Home Forks tile draws it (#478; lib/homeForks.ts), shared by the tile and the Forks page so
// both draw it the same way: a height's two competing blocks, how much of the hashrate (as share of blocks) built on
// each over time, from the first template to the next block. The winner (our active chain's block) grows up from the
// centre line in Bitcoin orange, the other block down. Every row of a list shares one log time axis (ForkAxis).

const fmt = (n: number) => n.toLocaleString("en-US");
const BTC = "#f7931a";
const H = 40, MID = H / 2, K = (MID - 1) / 100;
const TICKS: [number, string][] = [[0, "0"], [1000, "1s"], [10_000, "10s"], [60_000, "1m"], [600_000, "10m"]];

const OTHER_LABEL: Record<string, string> = {
  invalid_parent: "invalid parent", never_appeared: "never appeared", bitcoin_block: "unknown block",
  invalid_coinbase: "invalid coinbase", undetermined: "undetermined",
};
/** The other block's colour by its kind: red for invalid work, grey for a stale block, dim for the rest. */
export const otherColour = (kind: string) => (kind === "invalid_parent" || kind === "invalid_coinbase" ? "var(--sw-bad)" : kind === "stale" ? "var(--sw-muted)" : "var(--sw-dim)");
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const sum = (m: Mix) => m[0] + m[1] + m[2];
const how = (firstWork: boolean) => (firstWork ? "first template on it (our node's arrival not recorded)" : "reached our node");

function ForkSvg({ v, w, max }: { v: ForkView; w: number; max: number }) {
  const X = useMemo(() => logX(max, w - 8), [max, w]);
  const lc = otherColour(v.other.kind);
  const pid = `fk${v.height}`;
  const winName = v.winner.name ?? "the winning block";
  // the bands: one path per band (not a rect per step), and one hover over them that finds the step under the pointer
  const { bands, starts } = useMemo(() => {
    const keys = ["wf", "we", "wi", "of", "oe", "oi"] as const;
    const boxes: Record<(typeof keys)[number], Box[]> = { wf: [], we: [], wi: [], of: [], oe: [], oi: [] };
    const starts: number[] = [];
    v.steps.forEach((st, i) => {
      const t1 = i + 1 < v.steps.length ? v.steps[i + 1].t : v.end;
      const x = X(st.t), wd = Math.max(0.5, X(t1) - x);
      starts.push(x);
      const [wf, we, wi] = st.win, [of, oe, oi] = st.other;
      boxes.wf.push({ x, y: MID - wf * K, w: wd, h: wf * K });
      boxes.we.push({ x, y: MID - (wf + we) * K, w: wd, h: we * K });
      boxes.wi.push({ x, y: MID - (wf + we + wi) * K, w: wd, h: wi * K });
      boxes.of.push({ x, y: MID, w: wd, h: of * K });
      boxes.oe.push({ x, y: MID + of * K, w: wd, h: oe * K });
      boxes.oi.push({ x, y: MID + (of + oe) * K, w: wd, h: oi * K });
    });
    return { bands: Object.fromEntries(keys.map(k => [k, boxesPath(boxes[k])])) as Record<(typeof keys)[number], string>, starts };
  }, [v, X]);
  const [hover, setHover] = useState(-1);
  const st = hover >= 0 ? v.steps[hover] : null;
  const tip = st
    ? `${secs(st.t)}: ${sum(st.win).toFixed(1)}% of blocks building on ${winName}, ${sum(st.other).toFixed(1)}% on the other${st.win[2] + st.other[2] ? ` (${(st.win[2] + st.other[2]).toFixed(1)}% invalid work)` : ""}`
    : "";
  const out: React.ReactNode[] = [];
  for (const t of [1000, 10_000, 60_000, 600_000]) if (t < v.end) out.push(<line key={`g${t}`} x1={X(t)} x2={X(t)} y1={0} y2={H} className={s.grid} />);
  out.push(
    <g key="bands"
      onPointerMove={e => setHover(indexAt(starts, e.clientX - e.currentTarget.ownerSVGElement!.getBoundingClientRect().left))}
      onPointerLeave={() => setHover(-1)}>
      <title>{tip}</title>
      <rect x={0} y={0} width={X(v.end)} height={H} fill="transparent" />
      <path d={bands.wf} fill={BTC} />
      <path d={bands.we} fill={`url(#${pid}w)`} />
      <path d={bands.wi} style={{ fill: "var(--sw-bad)" }} />
      <path d={bands.of} style={{ fill: lc }} />
      <path d={bands.oe} fill={`url(#${pid}o)`} />
      <path d={bands.oi} style={{ fill: "var(--sw-bad)" }} />
    </g>,
  );
  out.push(<line key="mid" x1={0} x2={X(v.end)} y1={MID} y2={MID} className={s.midLine} />);
  const nx = X(v.end);
  // the two competing blocks with a block record: a bracket line on their own half where each arrived
  ([["win", v.winner], ["other", v.other]] as const).forEach(([side, b]) => {
    if (!b.arrival || !b.hash || (side === "other" && !v.other.recorded)) return;
    const x = X(b.arrival.t), up = side === "win";
    const label = `${b.name ?? "?"}'s block …${b.hash.slice(-6)}: ${how(b.arrival.firstWork)} at ${secs(b.arrival.t)}`;
    if (!(up && Math.abs(x - nx) < 50)) {
      const pos = clampLabel(x, 44, w);
      out.push(<text key={`l${side}`} x={pos.x} y={up ? -5 : H + 11} textAnchor={pos.anchor} className={s.chartDim}>…{b.hash.slice(-6)}</text>);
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
  const nextHeight = fmt(v.height);
  const nextPool = v.next.name ?? "?";
  const nextPos = clampLabel(nx, Math.max(nextHeight.length * 6.8, nextPool.length * 6.2), w);
  out.push(
    <g key="next">
      <title>{`${nextHeight} found by ${v.next.name ?? "an unidentified pool"}: ${v.next.arrival ? `${how(v.next.arrival.firstWork)} at ${secs(v.next.arrival.t)}` : `first template after it at ${secs(v.end)}`}`}</title>
      <text x={nextPos.x} y={-17} textAnchor={nextPos.anchor} className={s.nextH}>{nextHeight}</text>
      <text x={nextPos.x} y={-6} textAnchor={nextPos.anchor} className={s.nextP}>{nextPool}</text>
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

/** A row's header: the competing height (h - 1), linked to height h's Block page, and how long ago. */
function Head({ height, firstMs, now }: { height: number; firstMs: number | null; now: number }) {
  return (
    <div className={s.fh}>
      <Link href={`/height/${height}`} title={`templates for ${fmt(height)} on more than one parent`}><b>{fmt(height - 1)}</b></Link>
      {firstMs !== null && <span className={s.dim}>{agoText(firstMs, now)} ago</span>}
    </div>
  );
}

interface EpisodeProps {
  v: ForkView;
  /** The chart's width (the list's axis), px. */
  w: number;
  max: number;
  now: number;
  /** Marked (a link opened it). */
  hit?: boolean;
  /** Show the compact one-line template-builder strip below the chart (Forks page; Home keeps builders in hover/detail). */
  showBuilders?: boolean;
}

const builderHover = (c: ForkView["winner"]["credit"], ct: { text: string } | null): string => {
  if (!c || !ct) return "";
  return c.state === "provider" || c.state === "several" ? ` · built by ${ct.text}` : ` · ${ct.text}`;
};

function ForkEpisodeRow({ v, w, max, now, hit = false, showBuilders = false }: EpisodeProps) {
  const [open, setOpen] = useState(false);
  const lc = otherColour(v.other.kind);
  const kindWord = OTHER_LABEL[v.other.kind];
  const red = v.other.kind === "invalid_parent" || v.other.kind === "invalid_coinbase";
  const otherName = v.other.kind === "stale" ? v.other.name ?? "?" : kindWord;
  const winCredit = creditText(v.winner.credit);
  const otherCredit = v.other.kind === "stale" ? creditText(v.other.credit) : null;
  const winFeeds = v.winner.credit?.feeds ?? [];
  const otherFeeds = v.other.credit?.feeds ?? [];
  return (
    <div className={`${s.fk} ${hit ? s.fkHit : ""}`} data-height={v.height}>
      <Head height={v.height} firstMs={v.firstMs} now={now} />
      <div className={s.fb}>
        <button
          type="button"
          className={`${s.fn} ${s.fnBtn}`}
          aria-expanded={open}
          onClick={() => setOpen(o => !o)}
          title="Tap or click for competing block details, template builders and full hashes"
        >
          <span className={`${s.fnLine} ${s.fnWin}`} title={`the block that stayed in the chain${builderHover(v.winner.credit, winCredit)}`}>
            <i style={{ background: BTC }} />
            <span className={s.fnText}>{v.winner.name ?? "?"}</span>
            <span className={s.fnCaret} aria-hidden="true">{open ? "▾" : "▸"}</span>
          </span>
          <span className={`${s.fnLine} ${s.fnOther}`} style={red ? { color: "var(--sw-bad)" } : undefined}
            title={v.other.hash ? `the other parent: ${v.other.hash}${builderHover(v.other.credit, otherCredit)}` : "no other block: the invalid work built on the winner"}>
            <i style={{ background: lc }} />
            <span className={s.fnText}>{otherName}</span>
          </span>
        </button>
        <div className={s.fs}>{w > 0 && <ForkSvg v={v} w={w} max={max} />}</div>
        <div className={s.fc} title="share of blocks building on each block just before the first feed moved on to the next height">
          <div>{Math.round(v.endShares[0])}%</div>
          <div>{Math.round(v.endShares[1])}%</div>
        </div>
      </div>
      {showBuilders && (winCredit || otherCredit) && (
        <div className={s.fkBuilders}>
          <span className={s.dim}>template</span>
          {winCredit && (
            <span className={s.fkBuilderItem} title={winCredit.title}>
              <i style={{ background: BTC }} />
              {winCredit.text}
            </span>
          )}
          {otherCredit && (
            <span className={s.fkBuilderItem} title={otherCredit.title}>
              <i style={{ background: lc }} />
              {otherCredit.text}
            </span>
          )}
        </div>
      )}
      {v.other.hash && !v.other.recorded && !open && (
        <div className={s.hs} title={`the other parent: ${v.other.hash}`}>{v.other.hash}</div>
      )}
      {open && (
        <dl className={s.fkDetail}>
          <div>
            <dt>active chain ({fmt(v.height - 1)})</dt>
            <dd>
              {v.winner.name ?? "unidentified pool"}
              {winCredit && (
                <>
                  {" · "}
                  <span title={winCredit.title}>
                    template: <b>{winCredit.text}</b>
                    {winFeeds.length > 0 && ` (${winFeeds.join(", ")})`}
                  </span>
                </>
              )}
              {v.winner.arrival && ` · ${how(v.winner.arrival.firstWork)} at ${secs(v.winner.arrival.t)}`}
              {v.winner.hash && <span className={s.fkHash}>{v.winner.hash}</span>}
            </dd>
          </div>
          <div>
            <dt>other</dt>
            <dd>
              {v.other.kind === "stale" ? (v.other.name ?? "unidentified pool") : kindWord}
              {otherCredit && (
                <>
                  {" · "}
                  <span title={otherCredit.title}>
                    template: <b>{otherCredit.text}</b>
                    {otherFeeds.length > 0 && ` (${otherFeeds.join(", ")})`}
                  </span>
                </>
              )}
              {v.other.recorded && v.other.arrival && ` · ${how(v.other.arrival.firstWork)} at ${secs(v.other.arrival.t)}`}
              {v.other.hash ? <span className={s.fkHash}>{v.other.hash}</span> : " · built on the active chain's block"}
            </dd>
          </div>
          <div>
            <dt>next ({fmt(v.height)})</dt>
            <dd>
              {v.next.name ?? "unidentified pool"}
              {" · "}
              {v.next.arrival ? `${how(v.next.arrival.firstWork)} at ${secs(v.next.arrival.t)}` : `first template after it at ${secs(v.end)}`}
            </dd>
          </div>
          <div>
            <dt>end share</dt>
            <dd>{Math.round(v.endShares[0])}% active chain · {Math.round(v.endShares[1])}% other (just before the first feed moved on)</dd>
          </div>
        </dl>
      )}
    </div>
  );
}

export const ForkEpisode = memo(ForkEpisodeRow);

/** A row whose runs are still being read (or couldn't be): its header, and the chart's space kept. */
export function ForkEpisodePending({ row, now, hit = false, failed = false }: { row: HeightRow; now: number; hit?: boolean; failed?: boolean }) {
  const firsts = row.episodes.map(e => e.first_ms).filter((x): x is number => x !== null);
  return (
    <div className={`${s.fk} ${hit ? s.fkHit : ""}`} data-height={row.height}>
      <Head height={row.height} firstMs={firsts.length ? Math.min(...firsts) : null} now={now} />
      <div className={s.fb}>
        <div className={s.fn} />
        <div className={`${s.fs} ${s.fPending}`}>{failed ? "this height's work couldn't be read" : "loading…"}</div>
        <div className={s.fc} />
      </div>
    </div>
  );
}

/** The time axis every row shares, in the rows' grid so it lines up with their charts. */
export function ForkAxis({ max, width, axisRef, className = "" }: {
  max: number; width: number; axisRef: React.Ref<HTMLDivElement>; className?: string;
}) {
  const X = logX(max, Math.max(0, width - 8));
  return (
    <div className={`${s.fax} ${className}`}>
      <div className={s.fb}>
        <div />
        <div ref={axisRef}>
          {width > 0 && (
            <svg width={width} height={12} className={s.forkSvg} aria-hidden="true">
              {TICKS.filter(([t]) => t <= max).map(([t, l]) => <text key={l} x={X(t)} y={10} textAnchor={t ? "middle" : "start"} className={s.chartDim}>{l}</text>)}
            </svg>
          )}
        </div>
        <div />
      </div>
    </div>
  );
}

/**
 * The rows' views (lib/homeForks.ts forkViews): each row's runs read (/api/forks/timeline), kept while more rows are
 * added. views: by height, null before the first read; max: the shared axis's end.
 */
export function useForkViews(rows: readonly HeightRow[], columns: readonly GroupColumn[] | null, byFeed: ReadonlyMap<string, FeedShare> | null) {
  const heights = useMemo(() => (rows.length ? rows.map(r => r.height) : null), [rows]);
  const lanes = useForkLanes(heights, { keep: true });
  return useMemo(() => {
    if (!lanes) return { views: null, max: axisMax([]), pending: rows.length > 0, failed: new Set<number>() };
    const list = forkViews(rows, lanes, columns, byFeed);
    const failed = new Set(rows.filter(r => lanes.has(r.height) && !lanes.get(r.height)).map(r => r.height));
    return {
      views: new Map(list.map(v => [v.height, v])),
      max: axisMax(list),
      pending: rows.some(r => !lanes.has(r.height)),
      failed,
    };
  }, [rows, lanes, columns, byFeed]);
}
