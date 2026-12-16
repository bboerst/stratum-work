"use client";

import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SortedRow } from "@/types/tableTypes";
import { assignSetSlots, feedsBySet, setKey, slotColour, type SetSlots } from "@/lib/liveTable";
import { btc4, poolRows, sortPoolRows, type PoolRow, type PoolSort } from "@/lib/homeTable";
import type { FeedShare, FeedShares } from "@/lib/feedShares";
import { poolColour, poolFill } from "@/lib/poolPalette";
import { ehText, sumSeries, POINTS, SERIES_DAYS } from "@/lib/reportedHashrate";
import { useReportedHashrate } from "@/visuals/framework/data";
import s from "./Home.module.css";

// The live template table on the redesign's Home (#478): one row per pool paid (lib/homeTable.ts), its coinbase tags,
// share of blocks, the feeds mining for it as chips (a coloured square when two or more feeds carry the same
// transaction set), and the fees in its best template. Liveness without pulsing: a feed's chip lights and fades when it
// sends a template, a fee rise shows its "+" for a moment, rows glide when the order changes.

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
    <span ref={ref} className={s.chip} title={title}>
      <i className={colour ? undefined : s.solo} style={colour ? { background: colour } : undefined} />{feed}
    </span>
  );
});

/** The fees cell; a rise shows its "+" in green for a moment. */
const FeeCell = memo(function FeeCell({ fees }: { fees: number | null }) {
  const prev = useRef(fees);
  const delta = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const was = prev.current;
    prev.current = fees;
    const el = delta.current;
    if (!el || was === null || fees === null) return;
    // the rise as shown: the difference of the two displayed values, so a rise below 0.00005 never shows "+0.0000"
    const shown = Number(btc4(fees)) - Number(btc4(was));
    if (shown <= 0) return;
    el.textContent = `+${btc4(shown)}`;
    restart(el, s.showA, s.showB);
  }, [fees]);
  return (
    <td className={`${s.num} ${s.fee}`} title="The coinbase's outputs minus the block subsidy: the fees this template collects, the highest of the row's feeds">
      <span ref={delta} className={s.delta} aria-hidden="true" />{fees === null ? "–" : btc4(fees)}
    </td>
  );
});

function HashrateCell({ feeds, data }: { feeds: string[]; data: ReturnType<typeof useReportedHashrate> }) {
  const r = sumSeries(feeds, data);
  if (!r) return <td className={s.hr} title={data ? `No reported hashrate for ${feeds.join(", ")}` : "Loading the reported hashrate"} />;
  const vals = r.series.filter((x): x is number => x !== null);
  if (!vals.length) return <td className={s.hr} />;
  const mx = Math.max(...vals), mn = Math.min(...vals), rng = mx - mn || mx || 1;
  const pts = r.series.map((v, i) => (v === null ? null : `${i},${(13.5 - ((v - mn) / rng) * 13).toFixed(2)}`)).filter(Boolean).join(" ");
  const last = vals[vals.length - 1];
  const title = `${ehText(last)} EH/s reported by the pool (miningpoolstats), last ${SERIES_DAYS} days; not measured here`
    + `${r.reported.length > 1 ? ` (sum of ${r.reported.join(", ")})` : ""}${r.missing.length ? ` · no report for ${r.missing.join(", ")}` : ""}`;
  return (
    <td className={s.hr} title={title}>
      <svg viewBox={`0 0 ${POINTS - 1} 14`} preserveAspectRatio="none" aria-hidden="true"><polyline points={pts} vectorEffect="non-scaling-stroke" /></svg>
      <span>{ehText(last)}</span>
    </td>
  );
}

/** The table's options. Its own memo: React re-sets a radio's name and type on every render, and the table renders
 * for every template. */
const TableMenu = memo(function TableMenu({ sort, showHr, onSort, onToggleHr }: {
  sort: PoolSort; showHr: boolean; onSort: (v: PoolSort) => void; onToggleHr: () => void;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const choose = (v: PoolSort) => { onSort(v); if (menu.current) menu.current.open = false; };
  return (
    <details className={s.menu} ref={menu}>
      <summary title="options" aria-label="Table options">⋯</summary>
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
  paused: boolean;
  onPause: () => void;
}

function PoolTable({ rows, height, loading, shares, byFeed, paused, onPause }: Props) {
  const [sort, setSort] = useState<PoolSort>("share");
  const [showHr, setShowHr] = useState(false);
  useEffect(() => {
    // the viewer's last choices, read after the first render (browser storage isn't there on the server)
    const st = readStorage(SORT_KEY), hr = readStorage(HR_KEY);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (st === "share" || st === "latest") setSort(st);
    if (hr === "1") setShowHr(true);
  }, []);
  const chooseSort = useCallback((v: PoolSort) => { setSort(v); writeStorage(SORT_KEY, v); }, []);
  const toggleHr = useCallback(() => setShowHr(v => { writeStorage(HR_KEY, v ? "0" : "1"); return !v; }), []);
  const hr = useReportedHashrate(showHr);

  const pools = useMemo(() => sortPoolRows(poolRows(rows, f => byFeed?.get(f), shares?.blocks ?? null), sort), [rows, byFeed, shares, sort]);
  // colour slots for sets two or more feeds share now, kept from update to update while the set stays shared
  const [slotState] = useState(() => new Map<"last", SetSlots>());
  const slots = useMemo(() => {
    const next = assignSetSlots(slotState.get("last") ?? null, feedsBySet(rows, height));
    slotState.set("last", next);
    return next.slots;
  }, [rows, height, slotState]);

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
  const window_ = shares ? `blocks ${fmt(shares.from_height)}–${fmt(shares.to_height)}` : "the last 2,016 blocks";
  const shareTitle = (p: PoolRow) => (p.share === null
    ? `${p.pool}: no share of blocks known (its feeds' templates pay no identified pool, or none counted yet)`
    : `${p.pool} mined ${p.share.toFixed(1)}% of ${window_}. Inferred: feeds are joined to the pool by what their templates pay.`);
  const chipTitle = (r: SortedRow, slot: number | undefined) => {
    const k = setKey(r.merkle_branches);
    const parts = [`${r.pool_name} · ${r.height === height ? `height ${fmt(r.height)}` : `still on ${fmt(r.height)}`}`];
    if (!k) parts.push("empty template (coinbase only)");
    else if (slot !== undefined) parts.push("same colour: the exact same transaction set as other feeds");
    else parts.push("a transaction set no other feed has now");
    return parts.join(" · ");
  };

  return (
    <section className={`${s.card} ${s.tableCard}`} aria-label="Live templates">
      <div className={s.cardHead}>
        <h2>{height !== null ? `Templates for ${fmt(height)}` : "Templates"}</h2>
        <span className={s.hd}>
          <TableMenu sort={sort} showHr={showHr} onSort={chooseSort} onToggleHr={toggleHr} />
          <button type="button" className={s.freeze} aria-pressed={paused} onClick={onPause}
            title={paused ? "Show new templates again" : "Freeze the table; templates keep arriving in the background"}>
            {paused ? "▶" : "❚❚"}
          </button>
        </span>
      </div>
      <table className={`${s.tbl} ${showHr ? s.withHr : ""}`}>
        <thead>
          <tr>
            <th>pays · coinbase tag</th>
            <th title={`The pool's share of ${window_}${shares ? `: ${fmt(shares.not_collected)} by pools none of our feeds pay, ${fmt(shares.unidentified)} by unidentified pools` : ""}`}>share of blocks</th>
            <th className={s.hr} title="Hashrate as each pool reports it (miningpoolstats), last 7 days; not measured here">reported eh/s</th>
            <th>feeds · transaction set</th>
            <th className={s.num}>fees btc</th>
          </tr>
        </thead>
        <tbody ref={body}>
          {pools.map(p => {
            return (
              <tr key={p.pool} data-pool={p.pool}>
                <td className={s.pool} title={p.tags.length ? `${p.pool} · coinbase: ${p.tags.join(" | ")}` : p.pool}>
                  {p.pool}{p.tags.length > 0 && <span className={s.tg}>{p.tags.join(" ")}</span>}
                </td>
                <td className={s.sh} title={shareTitle(p)}>
                  <span className={s.share}>
                    {p.share !== null && <span className={s.bar} style={{ width: `${Math.max(1, (p.share / maxShare) * 60)}px`, background: poolFill(poolColour(p.pool)) }} />}
                    {p.share === null ? "–" : `${p.share.toFixed(1)}%`}
                  </span>
                </td>
                {showHr ? <HashrateCell feeds={p.feeds.map(f => f.pool_name)} data={hr} /> : <td className={s.hr} />}
                <td className={s.feeds}>
                  {p.feeds.map(f => {
                    const slot = f.height === height ? slots.get(setKey(f.merkle_branches)) : undefined;
                    return <FeedChip key={f.pool_name} feed={f.pool_name} stamp={stampOf(f)} slot={slot} title={chipTitle(f, slot)} />;
                  })}
                </td>
                <FeeCell fees={p.fees} />
              </tr>
            );
          })}
        </tbody>
      </table>
      {pools.length === 0 && (
        <div className={s.note} role="status">{loading ? "Loading templates…" : "Waiting for templates. Rows appear as pools send work (or change the Feeds filter)."}</div>
      )}
    </section>
  );
}

export default memo(PoolTable);
