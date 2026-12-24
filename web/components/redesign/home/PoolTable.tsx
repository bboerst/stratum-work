"use client";

import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type { SortedRow } from "@/types/tableTypes";
import { assignSetSlots, feedsBySet, setKey, slotColour, type SetSlots } from "@/lib/liveTable";
import { btc4, feeRiseText, filterForeignLiveRows, poolRows, sortPoolRows, type PoolRow, type PoolSort } from "@/lib/homeTable";
import type { FeedShare, FeedShares } from "@/lib/feedShares";
import { usePoolAddresses } from "@/lib/usePoolAddresses";
import { poolColour, poolFill } from "@/lib/poolPalette";
import { ehText, sumSeries, POINTS, SERIES_DAYS } from "@/lib/reportedHashrate";
import { useReportedHashrate } from "@/visuals/framework/data";
import type { ChangeEvent } from "@/lib/changeFeed";
import { ageCellState } from "@/lib/relativeAge";
import { useNow } from "@/lib/useNow";
import { InfoTip } from "@/components/TouchTooltip";
import { tipAttrs } from "@/lib/touchTooltip";
import s from "./Home.module.css";

// The live template table on the redesign's Home (#478): one row per pool paid (lib/homeTable.ts), its coinbase tags,
// share of blocks, the feeds mining for it as chips (a coloured square when two or more feeds carry the same
// transaction set), and the fees in its best template. Liveness without pulsing: a feed's chip lights and fades when it
// sends a template, a fee rise shows its "+" for a moment, what else changed (rsk, auxpow, txver, ...; the labels of
// "latest changes", lib/changeFeed.ts) shows as small tiles that flash and fade, rows glide when the order changes.

const fmt = (n: number) => n.toLocaleString("en-US");
const SORT_KEY = "sw-home-sort";
const HR_KEY = "sw-home-reported-hashrate";

function readStorage(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}
function writeStorage(key: string, value: string) {
  try { window.localStorage.setItem(key, value); } catch { /* private mode: the choice lasts this visit */ }
}

/** Restart a one-shot CSS animation: alternate between two classes running identical keyframes (no reflow). */
function restart(el: HTMLElement, a: string, b: string) {
  const next = el.classList.contains(a) ? b : a;
  el.classList.remove(a, b);
  el.classList.add(next);
}

/** A feed's chip; lights up when the feed's template changes (a new one arrived), then fades. */
const FeedChip = memo(function FeedChip({ feed, stamp, slot, title }: { feed: string; stamp: string; slot: number | undefined; title: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const first = useRef(true);
  // before paint, so the restart lands in the frame that drew the new template (no extra style pass)
  useLayoutEffect(() => {
    if (first.current) { first.current = false; return; }
    if (ref.current) restart(ref.current, s.litA, s.litB);
  }, [stamp]);
  const colour = slotColour(slot);
  return (
    <span ref={ref} className={s.chip} {...tipAttrs(title)}>
      <i className={colour ? undefined : s.solo} style={colour ? { background: colour } : undefined} />{feed}
    </span>
  );
});

/** Labels left off the tiles: the transaction set changes with nearly every template, and the chip's flash and the
 * fee rise already show it. */
const NO_TILE = new Set(["tx"]);
/** How long a template's tiles stay. */
const TILES_MS = 1600;

/** What changed in the row's newest template, as tiles that flash and fade (none for the changes there at mount). */
const ChangeTiles = memo(function ChangeTiles({ ev }: { ev: ChangeEvent | undefined }) {
  const [initial] = useState(ev?.key);
  // the newest event shown, and the last one taken down; a template's tiles show once
  const [shown, setShown] = useState<ChangeEvent | undefined>(undefined);
  const [gone, setGone] = useState<string | undefined>(undefined);
  if (ev && ev.key !== initial && ev.key !== shown?.key && ev.key !== gone) setShown(ev);
  // taken off the page after TILES_MS by a timer, not hidden by a CSS animation: a running or pending animation
  // keeps the browser drawing frames (a fade measured +7 CPU points on Home, a delayed hide +3; #493)
  useEffect(() => {
    if (!shown) return;
    const id = window.setTimeout(() => { setGone(shown.key); setShown(undefined); }, TILES_MS);
    return () => window.clearTimeout(id);
  }, [shown]);
  const labels = shown ? shown.labels.filter(l => !NO_TILE.has(l.short)) : [];
  if (!shown || !labels.length) return null;
  return (
    <span className={s.tiles} aria-hidden="true">
      {labels.map(l => <i key={l.short}>{l.short}</i>)}
    </span>
  );
});

/** The fees cell; a rise shows its "+" in green for a moment, the other changes as tiles beside it. */
const FeeCell = memo(function FeeCell({ fees, ev }: { fees: number | null; ev: ChangeEvent | undefined }) {
  const prev = useRef(fees);
  const delta = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const was = prev.current;
    prev.current = fees;
    const el = delta.current;
    if (!el || was === null || fees === null) return;
    const rise = feeRiseText(was, fees);
    if (!rise) return;
    el.textContent = rise;
    restart(el, s.showA, s.showB);
  }, [fees]);
  return (
    <td className={`${s.num} ${s.fee}`} {...tipAttrs("The coinbase's outputs minus the block subsidy: the fees this template collects, the highest of the row's feeds")}>
      <span className={s.feeIn}><ChangeTiles ev={ev} /><span ref={delta} className={s.delta} aria-hidden="true" />{fees === null ? "–" : btc4(fees)}</span>
    </td>
  );
});

/** Time since this row's newest template arrived (#324). Subscribes to the shared 1s clock only while live, so the
 * rest of the table never re-renders on the tick, and freezes when paused. */
const AgeCell = memo(function AgeCell({ latest, oldest, feedCount, pausedAt }: {
  latest: number; oldest: number; feedCount: number; pausedAt: number | null;
}) {
  const liveNow = useNow(1000, pausedAt === null && latest > 0);
  const { text, title, ariaLabel, quiet, partialQuiet, paused } = ageCellState({
    latest, oldest, feedCount, liveNow, pausedAt,
  });
  return (
    <td
      className={`${s.num} ${s.ageCol} ${quiet ? s.ageQuiet : ""} ${paused ? s.agePaused : ""}`}
      {...tipAttrs(title)}
      aria-label={ariaLabel}
    >
      {partialQuiet && <span className={s.quietDot} aria-hidden="true" />}
      {text}
    </td>
  );
});

function hashrateInfo(feeds: string[], data: ReturnType<typeof useReportedHashrate>) {
  const r = sumSeries(feeds, data);
  if (!r) return { pts: null, last: null, title: data ? `No reported hashrate for ${feeds.join(", ")}` : "Loading the reported hashrate" };
  const vals = r.series.filter((x): x is number => x !== null);
  if (!vals.length) return { pts: null, last: null, title: `No reported hashrate for ${feeds.join(", ")}` };
  const mx = Math.max(...vals), mn = Math.min(...vals), rng = mx - mn || mx || 1;
  const pts = r.series.map((v, i) => (v === null ? null : `${i},${(13.5 - ((v - mn) / rng) * 13).toFixed(2)}`)).filter(Boolean).join(" ");
  const last = vals[vals.length - 1];
  const title = `${ehText(last)} EH/s reported by the pool (miningpoolstats), last ${SERIES_DAYS} days; not measured here`
    + `${r.reported.length > 1 ? ` (sum of ${r.reported.join(", ")})` : ""}${r.missing.length ? ` · no report for ${r.missing.join(", ")}` : ""}`;
  return { pts, last, title };
}

function HashrateCell({ feeds, data, open, onToggle }: {
  feeds: string[]; data: ReturnType<typeof useReportedHashrate>; open: boolean; onToggle: () => void;
}) {
  const { pts, last, title } = hashrateInfo(feeds, data);
  if (last === null || !pts) return <td className={s.hr} {...tipAttrs(title)} />;
  return (
    <td className={s.hr}>
      <button type="button" className={s.hrBtn} aria-expanded={open} onClick={onToggle} title={title}>
        <span className={s.hrPhoneLabel}>reported</span>
        <svg viewBox={`0 0 ${POINTS - 1} 14`} preserveAspectRatio="none" aria-hidden="true"><polyline points={pts} vectorEffect="non-scaling-stroke" /></svg>
        <span className={s.hrVal}>{ehText(last)}</span>
        <span className={s.hrPhoneLabel}>EH/s</span>
        <span className={s.hrCaret} aria-hidden="true">{open ? "▾" : "▸"}</span>
      </button>
    </td>
  );
}

const DotsIcon = () => (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
    <circle cx="2.5" cy="7" r="1.25" /><circle cx="7" cy="7" r="1.25" /><circle cx="11.5" cy="7" r="1.25" />
  </svg>
);
const PauseIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
    <rect x="2" y="1.5" width="2.8" height="9" /><rect x="7.2" y="1.5" width="2.8" height="9" />
  </svg>
);
const PlayIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
    <polygon points="2.5,1.5 10.5,6 2.5,10.5" />
  </svg>
);

/** The table's options. Its own memo: React re-sets a radio's name and type on every render, and the table renders
 * for every template. */
const TableMenu = memo(function TableMenu({ sort, showHr, onSort, onToggleHr }: {
  sort: PoolSort; showHr: boolean; onSort: (v: PoolSort) => void; onToggleHr: () => void;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const choose = (v: PoolSort) => { onSort(v); if (menu.current) menu.current.open = false; };
  return (
    <details className={s.menu} ref={menu}>
      <summary title="Table options" aria-label="Table options"><DotsIcon /></summary>
      <div className={s.pop}>
        <div className={s.ph}>sort by</div>
        <label><input type="radio" name="home-sort" checked={sort === "share"} onChange={() => choose("share")} /> share of blocks</label>
        <label><input type="radio" name="home-sort" checked={sort === "latest"} onChange={() => choose("latest")} /> latest template</label>
        <div className={s.ph} style={{ marginTop: 8 }}>show</div>
        <label><input type="checkbox" checked={showHr} onChange={onToggleHr} /> reported hashrate</label>
      </div>
    </details>
  );
});

const stampOf = (r: SortedRow) => `${r.timestamp}|${r.job_id ?? ""}`;

interface Props {
  rows: readonly SortedRow[];
  height: number | null;
  loading: boolean;
  shares: FeedShares | null;
  byFeed: ReadonlyMap<string, FeedShare> | null;
  /** Wall-clock ms when pause was engaged (non-null means paused), so relative ages freeze cleanly while paused. */
  pausedAt: number | null;
  onPause: () => void;
  /** "Latest changes" events, newest first: each row's newest one flashes as tiles. */
  changes: readonly ChangeEvent[];
}

function PoolTable({ rows, height, loading, shares, byFeed, pausedAt, onPause, changes }: Props) {
  const paused = pausedAt !== null;
  const [sort, setSort] = useState<PoolSort>("share");
  const [showHr, setShowHr] = useState(false);
  const [expandedHr, setExpandedHr] = useState<string | null>(null);
  useEffect(() => {
    // the viewer's last choices, read after the first render (browser storage isn't there on the server)
    const st = readStorage(SORT_KEY), hr = readStorage(HR_KEY);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (st === "share" || st === "latest") setSort(st);
    if (hr === "1") setShowHr(true);
  }, []);
  const chooseSort = useCallback((v: PoolSort) => { setSort(v); writeStorage(SORT_KEY, v); }, []);
  const toggleHr = useCallback(() => setShowHr(v => { writeStorage(HR_KEY, v ? "0" : "1"); if (v) setExpandedHr(null); return !v; }), []);
  const toggleHrDetail = useCallback((pool: string) => setExpandedHr(cur => (cur === pool ? null : pool)), []);
  const hr = useReportedHashrate(showHr);
  const poolAddresses = usePoolAddresses();

  const { rows: cleanRows, excluded: foreignExcluded } = useMemo(
    () => filterForeignLiveRows(rows, f => byFeed?.get(f)?.pool, poolAddresses),
    [rows, byFeed, poolAddresses],
  );
  const pools = useMemo(() => sortPoolRows(poolRows(cleanRows, f => byFeed?.get(f), shares?.blocks ?? null), sort), [cleanRows, byFeed, shares, sort]);
  // each feed's newest change; none while the table is frozen
  const latest = useMemo(() => {
    const m = new Map<string, ChangeEvent>();
    if (!paused) for (const e of changes) if (!m.has(e.feed)) m.set(e.feed, e);
    return m;
  }, [changes, paused]);
  const newestFor = (p: PoolRow) => {
    let best: ChangeEvent | undefined;
    for (const f of p.feeds) { const e = latest.get(f.pool_name); if (e && (!best || e.at > best.at)) best = e; }
    return best;
  };

  // colour slots for sets two or more feeds share now, kept from update to update while the set stays shared
  const [slotState] = useState(() => new Map<"last", SetSlots>());
  const slots = useMemo(() => {
    const next = assignSetSlots(slotState.get("last") ?? null, feedsBySet(cleanRows, height));
    slotState.set("last", next);
    return next.slots;
  }, [cleanRows, height, slotState]);

  // rows glide to their new place when the order changes (FLIP)
  const body = useRef<HTMLTableSectionElement>(null);
  const tops = useRef(new Map<string, number>());
  const order = pools.map(p => p.pool).join("\0");
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    // read every row's place first, then move only the rows that moved: one layout, transforms only
    const next = new Map<string, number>();
    const moved: [HTMLTableRowElement, number][] = [];
    for (const tr of el.querySelectorAll<HTMLTableRowElement>("tr[data-pool]")) {
      const top = tr.getBoundingClientRect().top + window.scrollY;
      next.set(tr.dataset.pool!, top);
      const was = tops.current.get(tr.dataset.pool!);
      if (was !== undefined && Math.abs(was - top) >= 1) moved.push([tr, was - top]);
    }
    tops.current = next;
    if (!moved.length) return;
    for (const [tr, dy] of moved) {
      tr.style.transition = "none";
      tr.style.transform = `translateY(${dy}px)`;
    }
    void el.offsetHeight;
    for (const [tr] of moved) {
      tr.style.transition = "transform .5s ease";
      tr.style.transform = "";
      tr.addEventListener("transitionend", () => { tr.style.transition = ""; }, { once: true });
    }
  }, [order]);

  const maxShare = Math.max(1, ...pools.map(p => p.share ?? 0));
  const hasWindow = shares !== null && shares.blocks > 0 && shares.from_height !== null && shares.to_height !== null;
  const window_ = hasWindow ? `blocks ${fmt(shares.from_height!)}–${fmt(shares.to_height!)}` : "the last 2,016 blocks";
  const shareTitle = (p: PoolRow) => {
    if (p.share === null) {
      return `${p.pool}: no share of blocks known (its feeds' templates pay no identified pool, or none counted yet)`;
    }
    const foreignSets = p.feeds.reduce((sum, f) => sum + (byFeed?.get(f.pool_name)?.foreign_sets ?? 0), 0);
    const foreignNote = foreignSets > 0 ? ` Left out ${fmt(foreignSets)} transaction sets whose coinbase paid another pool.` : "";
    return `${p.pool} mined ${p.share.toFixed(1)}% of ${window_}. Inferred: feeds are joined to the pool by what their templates pay.${foreignNote}`;
  };
  const chipTitle = (r: SortedRow, slot: number | undefined) => {
    const k = setKey(r.merkle_branches);
    const parts = [`${r.pool_name} · ${r.height === height ? `height ${fmt(r.height)}` : `still on ${fmt(r.height)}`}`];
    if (!k) parts.push("empty template (coinbase only)");
    else if (slot !== undefined) parts.push("same colour: the exact same transaction set as other feeds");
    else parts.push("a transaction set no other feed has now");
    const fs = byFeed?.get(r.pool_name)?.foreign_sets ?? 0;
    if (fs > 0) parts.push(`${fmt(fs)} sets paying another pool left out of its block share`);
    return parts.join(" · ");
  };

  return (
    <section className={`${s.card} ${s.tableCard}`} aria-label="Live templates">
      <div className={s.cardHead}>
        <Link href="/table" className={s.tableHeadLink} title="Open full live templates table">
          <h2>{height !== null ? `Templates for ${fmt(height)}` : "Templates"}</h2>
          <span className={s.more} aria-hidden="true">›</span>
        </Link>
        <span className={s.hd}>
          {paused && <span className={s.pausedBadge} role="status">paused</span>}
          <TableMenu sort={sort} showHr={showHr} onSort={chooseSort} onToggleHr={toggleHr} />
          <button type="button" className={s.freeze} aria-pressed={paused} onClick={onPause}
            aria-label={paused ? "Resume table updates" : "Freeze table updates"}
            title={paused ? "Show new templates again" : "Freeze the table; templates keep arriving in the background"}>
            {paused ? <PlayIcon /> : <PauseIcon />}
          </button>
        </span>
      </div>
      <table className={`${s.tbl} ${showHr ? s.withHr : ""}`}>
        <thead>
          <tr>
            <th>pays · coinbase tag</th>
            <th><InfoTip text={`The pool's share of ${window_}${hasWindow ? `: ${fmt(shares.not_collected)} by pools none of our feeds pay, ${fmt(shares.unidentified)} by unidentified pools` : ""}`}>share of blocks</InfoTip></th>
            <th className={s.hr}><InfoTip text="Hashrate as each pool reports it (miningpoolstats), last 7 days; not measured here">reported eh/s</InfoTip></th>
            <th>feeds · transaction set</th>
            <th className={s.num}>fees btc</th>
            <th className={`${s.num} ${s.ageCol}`}><InfoTip text="Time since this pool's newest template arrived; turns amber after 3 minutes without an update">updated</InfoTip></th>
          </tr>
        </thead>
        <tbody ref={body}>
          {pools.map(p => {
            const feedNames = p.feeds.map(f => f.pool_name);
            const hrOpen = showHr && expandedHr === p.pool;
            const hrDetail = hrOpen ? hashrateInfo(feedNames, hr).title : null;
            return (
              <React.Fragment key={p.pool}>
                <tr data-pool={p.pool}>
                  <td className={s.pool} {...tipAttrs(p.tags.length ? `${p.pool} · coinbase: ${p.tags.join(" | ")}` : undefined)}>
                    {p.pool}{p.tags.length > 0 && <span className={s.tg}>{p.tags.join(" ")}</span>}
                  </td>
                  <td className={s.sh} {...tipAttrs(shareTitle(p))}>
                    <span className={s.share}>
                      {p.share !== null && <span className={s.bar} style={{ width: `${Math.max(1, (p.share / maxShare) * 60)}px`, background: poolFill(poolColour(p.pool)) }} />}
                      {p.share === null ? "–" : `${p.share.toFixed(1)}%`}
                    </span>
                  </td>
                  {showHr ? <HashrateCell feeds={feedNames} data={hr} open={hrOpen} onToggle={() => toggleHrDetail(p.pool)} /> : <td className={s.hr} />}
                  <td className={s.feeds}>
                    {p.feeds.map(f => {
                      const slot = f.height === height ? slots.get(setKey(f.merkle_branches)) : undefined;
                      return <FeedChip key={f.pool_name} feed={f.pool_name} stamp={stampOf(f)} slot={slot} title={chipTitle(f, slot)} />;
                    })}
                  </td>
                  <FeeCell fees={p.fees} ev={newestFor(p)} />
                  <AgeCell latest={p.latest} oldest={p.oldest} feedCount={p.feeds.length} pausedAt={pausedAt} />
                </tr>
                {hrDetail && (
                  <tr className={s.hrDetailRow}>
                    <td colSpan={6}>{hrDetail}</td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
      {pools.length === 0 ? (
        <div className={s.note} role="status">{loading ? "Loading templates…" : "Waiting for templates. Rows appear as pools send work (or change the Feeds filter)."}</div>
      ) : (
        <div className={s.tblLegend}>
          <span><i className={s.soloSq} aria-hidden="true" /> own transaction set</span>
          <span><i className={s.sharedSq} aria-hidden="true" /> matching colour = identical transaction set</span>
          {foreignExcluded.length > 0 && (
            <span {...tipAttrs(`Left out of live rows because the latest template's coinbase pays a different pool than the feed's usual one: ${foreignExcluded.map(e => `${e.feed} → ${e.paid}`).join(", ")}`)}>
              {foreignExcluded.length} {foreignExcluded.length === 1 ? "feed" : "feeds"} left out (paying another pool)
            </span>
          )}
        </div>
      )}
    </section>
  );
}

export default memo(PoolTable);
