"use client";

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Pause, Play, Settings2 } from "lucide-react";
import BlocksStrip from "../BlocksStrip";
import { useStreamStatus } from "@/lib/DataStreamContext";
import { useLatencyAdjusted } from "../TimingDisplayContext";
import { compareLetters } from "@/lib/connectionRows";
import { usePoolFilter } from "../PoolFilterContext";
import { useFeedShares, useLiveTemplateRows, usePoolAddresses } from "@/visuals/framework/data";
import { LIVE_SORTS, assignSetSlots, feedsBySet, setKey, sortLiveRows, type LiveSort, type SetSlots } from "@/lib/liveTable";
import type { SortedRow } from "@/types/tableTypes";
import LiveTableRow, { type ParentKind } from "./LiveTableRow";
import TemplateDetail from "./TemplateDetail";
import CooperateCard from "./CooperateCard";
import SameSetsCard from "./SameSetsCard";
import { sameSets } from "@/lib/sameSets";
import c from "./HomeCards.module.css";
import { COLUMNS, COLUMNS_STORAGE_KEY, readColumns, DEFAULT_COLUMNS, type ColumnKey } from "./liveColumns";
import s from "./LiveTable.module.css";

// The redesign's Home (#446; mockup docs/design/redesign, Home), shown instead of today's with ENABLE_REDESIGN on
// (app/page.tsx): the blocks strip, then the live templates table, one row per pool, with the selected row's template
// in a panel beside it (under the row on a narrow screen), then the summary cards (#454). Data only through visuals/framework/data.ts.

const fmt = (n: number) => n.toLocaleString("en-US");
/** Side by side from this width; below it the panel opens under its row. */
const SIDE_MIN_PX = 1120;
const SORT_KEY = "sw-live-sort";
const rowKeyOf = (r: SortedRow) => (r.connection ? `${r.pool_name}\0${r.connection}` : r.pool_name);

function readStorage(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}
function writeStorage(key: string, value: string) {
  try { window.localStorage.setItem(key, value); } catch { /* private mode: the choice lasts this visit */ }
}

/** Each row's parent: the block most current-height rows build on ("tip"), an older height, or another block. */
function parentKinds(rows: readonly SortedRow[], height: number | null): Map<string, ParentKind> {
  const counts = new Map<string, number>();
  for (const r of rows) if (r.height === height && !r.connection) counts.set(r.prev_hash, (counts.get(r.prev_hash) ?? 0) + 1);
  let main = "";
  let n = -1;
  for (const [p, c] of counts) if (c > n) { main = p; n = c; }
  const out = new Map<string, ParentKind>();
  for (const r of rows) out.set(rowKeyOf(r), r.height !== height ? "prev" : r.prev_hash === main ? "tip" : "other");
  return out;
}

function useWide(): boolean {
  const [wide, setWide] = useState(true);
  useEffect(() => {
    const m = window.matchMedia(`(min-width: ${SIDE_MIN_PX}px)`);
    const on = () => setWide(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return wide;
}

export default function RedesignHome() {
  const router = useRouter();
  const [paused, setPaused] = useState(false);
  const { rows, height, loading, firstAtHeight: firstMs, letterOf } = useLiveTemplateRows({ paused });
  const { shares, byFeed, error: sharesError } = useFeedShares();
  const poolAddresses = usePoolAddresses();
  const { burstsByPool, allConnections, setAllConnections } = useStreamStatus();
  const [latencyAdjusted, setLatencyAdjusted] = useLatencyAdjusted("table");
  const { allPools, hiddenPools } = usePoolFilter();
  const wide = useWide();

  const [sort, setSort] = useState<LiveSort>("share");
  const [columns, setColumns] = useState<Record<ColumnKey, boolean>>(DEFAULT_COLUMNS);
  useEffect(() => {
    // the viewer's last choices, read after the first render (browser storage isn't there on the server)
    const stored = readStorage(SORT_KEY);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (stored && LIVE_SORTS.some(x => x.value === stored)) setSort(stored as LiveSort);
    setColumns(readColumns(readStorage(COLUMNS_STORAGE_KEY)));
  }, []);
  const chooseSort = (v: LiveSort) => { setSort(v); writeStorage(SORT_KEY, v); };
  const toggleColumn = (k: ColumnKey) => setColumns(prev => {
    const next = { ...prev, [k]: !prev[k] };
    writeStorage(COLUMNS_STORAGE_KEY, JSON.stringify(next));
    return next;
  });
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent) => { if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setMenuOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", esc); };
  }, [menuOpen]);
  // Keep the open menu on screen: it hangs left from its button, which on a phone sits at the left edge.
  const menuBoxRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const m = menuBoxRef.current;
    if (!menuOpen || !m) return;
    const place = () => {
      m.style.transform = "";
      const r = m.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const dx = r.left < 8 ? 8 - r.left : r.right > vw - 8 ? vw - 8 - r.right : 0;
      if (dx) m.style.transform = `translateX(${dx}px)`;
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [menuOpen]);

  // --- derived per update (rows change at most every 150 ms) ---
  const shareOf = useCallback((feed: string) => {
    const f = byFeed?.get(feed);
    return f?.pool ? f.blocks ?? 0 : null;
  }, [byFeed]);
  const sorted = useMemo(() => sortLiveRows(rows, sort, shareOf, height, compareLetters), [rows, sort, shareOf, height]);
  const kinds = useMemo(() => parentKinds(rows, height), [rows, height]);
  // per set, the feeds carrying it; an unchanged list keeps its array, so memoized rows don't re-render for it
  const [interned] = useState(() => new Map<string, string[]>());
  const sets = useMemo(() => {
    // every connection counts: one pool's other connection can share a set with another pool's feed
    const next = feedsBySet(rows, height, true);
    if (interned.size > 500) interned.clear();
    for (const [k, list] of next) {
      const j = `${k}|${list.join("\0")}`;
      const old = interned.get(j);
      if (old) next.set(k, old); else interned.set(j, list);
    }
    return next;
  }, [rows, height, interned]);
  // each shared set's colour slot, kept from update to update while the set stays shared
  const [slotState] = useState(() => new Map<"last", SetSlots>());
  const slots = useMemo(() => {
    const next = assignSetSlots(slotState.get("last") ?? null, sets);
    slotState.set("last", next);
    return next.slots;
  }, [sets, slotState]);
  // the "Same transactions" card: the same rows, sets and colour slots as the table
  // kept as the same object while what it shows is unchanged, so the card skips most updates (a new template
  // usually doesn't change which feeds share a set)
  const [sameSetsPrev] = useState(() => new Map<string, ReturnType<typeof sameSets>>());
  const sameSetsData = useMemo(() => {
    const next = sameSets(rows, height, sets, slots);
    const sig = JSON.stringify(next);
    const old = sameSetsPrev.get(sig);
    if (old) return old;
    sameSetsPrev.clear();
    sameSetsPrev.set(sig, next);
    return next;
  }, [rows, height, sets, slots, sameSetsPrev]);
  const maxShare = useMemo(() => Math.max(0, ...rows.map(r => shareOf(r.pool_name) ?? 0)), [rows, shareOf]);
  const shareWindow = useMemo(() => (shares
    ? { blocks: shares.blocks, from: shares.from_height, to: shares.to_height, notCollected: shares.not_collected, unidentified: shares.unidentified }
    : null), [shares]);
  const baseRows = useMemo(() => {
    const out = new Map<string, SortedRow>();
    for (const r of sorted) if (!r.connection) out.set(r.pool_name, r);
    return out;
  }, [sorted]);
  // a pool's own row shows its letter while another connection's row is below it
  const letters = useMemo(() => {
    const out = new Map<string, string>();
    for (let i = 0; i + 1 < sorted.length; i++) {
      const r = sorted[i];
      if (r.connection || !sorted[i + 1].connection) continue;
      const l = letterOf(r.pool_name, r.site, r.replica);
      if (l) out.set(r.pool_name, l);
    }
    return out;
  }, [sorted, letterOf]);

  // --- selection, hover ---
  const [selected, setSelected] = useState<string | null>(null);
  const [hoverSet, setHoverSet] = useState<string | null>(null);
  const select = useCallback((k: string) => setSelected(prev => (prev === k ? null : k)), []);
  const closePanel = useCallback(() => setSelected(null), []);
  const selRow = selected ? sorted.find(r => rowKeyOf(r) === selected) ?? null : null;

  const visibleColumns = COLUMNS.filter(c => columns[c.key]);
  const colSpan = visibleColumns.length + 1;

  // --- the wedge joining the selected row to the side panel (side by side only) ---
  const gridRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const sideRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const wedgeRef = useRef<SVGSVGElement>(null);
  const selIndex = selRow ? sorted.indexOf(selRow) : -1;
  const drawWedge = useCallback(() => {
    const w = wedgeRef.current, g = gridRef.current, c = cardRef.current, d = sideRef.current, wrap = wrapRef.current;
    if (!w) return;
    // closed panel (the aside is gone), or nothing to join: hide the edge
    if (!g || !c || !d || !wrap) { w.style.display = "none"; return; }
    const tr = selected ? wrap.querySelector<HTMLElement>(`tr[aria-selected="true"]`) : null;
    if (!tr || !wide) { w.style.display = "none"; return; }
    const G = g.getBoundingClientRect(), C = c.getBoundingClientRect(), D = d.getBoundingClientRect(), R = tr.getBoundingClientRect();
    const rt = R.top - G.top, rb = R.bottom - G.top;
    const x0 = C.right - G.left - 1, wd = D.left - G.left + 1 - x0, dt = D.top - G.top + 1, db = D.bottom - G.top - 1;
    if (wd <= 0) { w.style.display = "none"; return; }
    const a = (wd * 0.6).toFixed(1), b = (wd * 0.4).toFixed(1);
    w.style.display = "block";
    w.style.left = `${x0}px`;
    w.setAttribute("width", String(wd));
    w.setAttribute("height", String(G.height));
    const fill = `M0 ${rt} C${a} ${rt} ${b} ${dt} ${wd} ${dt} L${wd} ${db} C${b} ${db} ${a} ${rb} 0 ${rb} Z`;
    const edge = `M0 ${rt} C${a} ${rt} ${b} ${dt} ${wd} ${dt} M${wd} ${db} C${b} ${db} ${a} ${rb} 0 ${rb}`;
    w.querySelector("[data-f]")?.setAttribute("d", fill);
    w.querySelector("[data-e]")?.setAttribute("d", edge);
  }, [selected, wide]);
  // redrawn when the selected row moves (a re-sort), not on every update
  useLayoutEffect(drawWedge, [drawWedge, selIndex, sorted.length, columns]);
  useEffect(() => {
    if (!selected || !wide) return;
    let raf = 0;
    const later = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(drawWedge); };
    window.addEventListener("scroll", later, { passive: true });
    window.addEventListener("resize", later);
    const ro = new ResizeObserver(later);
    if (sideRef.current) ro.observe(sideRef.current);
    return () => { cancelAnimationFrame(raf); window.removeEventListener("scroll", later); window.removeEventListener("resize", later); ro.disconnect(); };
  }, [selected, wide, drawWedge]);

  // the inline panel (narrow screens) spans the visible width of the table's scroll box
  const [wrapWidth, setWrapWidth] = useState(0);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWrapWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const onBlockClick = (h: number) => { if (h > 0) router.push(`/height/${h}`); };

  const detail = selRow && (
    <TemplateDetail
      row={selRow}
      height={height}
      parent={kinds.get(rowKeyOf(selRow)) ?? "tip"}
      share={byFeed?.get(selRow.pool_name)}
      shareWindow={shareWindow}
      setFeeds={sets.get(setKey(selRow.merkle_branches))}
      setSlot={slots.get(setKey(selRow.merkle_branches))}
      poolAddresses={poolAddresses}
      burst={selRow.connection ? undefined : burstsByPool?.[selRow.pool_name]}
      onClose={closePanel}
    />
  );
  const legend = useMemo(() => {
    let other = false;
    for (const k of kinds.values()) if (k === "other") other = true;
    return { other };
  }, [kinds]);

  const empty = sorted.length === 0;
  return (
    <main className={`${s.page} font-ui text-sw-text`}>
      <div className={`${s.card} ${s.stripCard}`}>
        <BlocksStrip onBlockClick={onBlockClick} selectedBlockHeight={-1} />
      </div>

      <div className={s.grid} ref={gridRef}>
        <section className={`${s.card} ${s.tableCard}`} ref={cardRef} aria-label="Live templates">
          <div className={s.chead}>
            <div className={s.title}>
              <h2>{height !== null ? `Templates for ${fmt(height)}` : "Templates"}</h2>
            </div>
            <div className={s.controls}>
              {legend.other && (
                <span className={`${s.legend} ${s.other}`} title="Builds on a different block at the same height from the other feeds">
                  <i className={s.ring} aria-hidden="true" />Other parent
                </span>
              )}
              <button type="button" className={s.btn} aria-pressed={paused} onClick={() => setPaused(p => !p)}
                title={paused ? "Show new templates again" : "Freeze the table; templates keep arriving in the background"}>
                {paused ? <Play className="h-3.5 w-3.5" aria-hidden="true" /> : <Pause className="h-3.5 w-3.5" aria-hidden="true" />}
                {paused ? "Resume" : "Pause"}
              </button>
              <div className={s.seg} role="group" aria-label="Sort by">
                {LIVE_SORTS.map(o => (
                  <button key={o.value} type="button" aria-pressed={sort === o.value} onClick={() => chooseSort(o.value)}>{o.label}</button>
                ))}
              </div>
              <div className={s.menuWrap} ref={menuRef}>
                <button type="button" className={s.btn} aria-expanded={menuOpen} aria-haspopup="true" onClick={() => setMenuOpen(o => !o)} title="Columns and settings">
                  <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />Columns
                </button>
                {menuOpen && (
                  <div className={s.menu} ref={menuBoxRef} role="group" aria-label="Columns and settings">
                    <label title="Subtract each pool's measured network latency (RTT/2) from the receive time">
                      <input type="checkbox" checked={latencyAdjusted} onChange={() => setLatencyAdjusted(!latencyAdjusted)} />
                      Latency adjusted
                    </label>
                    <label title="A row below a pool's row for each of its other connections while that connection's latest work matches no other connection's (only the cells that differ)">
                      <input type="checkbox" checked={allConnections} onChange={() => setAllConnections(!allConnections)} />
                      Every connection
                    </label>
                    <hr />
                    <h3>Columns</h3>
                    {COLUMNS.map(c => (
                      <label key={c.key} title={c.title}>
                        <input type="checkbox" checked={columns[c.key]} onChange={() => toggleColumn(c.key)} />
                        {c.label}
                      </label>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className={s.wrap} ref={wrapRef} onScroll={selected && wide ? drawWedge : undefined}>
            <table className={s.tbl}>
              <thead>
                <tr>
                  <th>Pool</th>
                  {visibleColumns.map(c => (
                    <th key={c.key} className={c.right ? s.right : undefined} title={c.key === "share" && shares
                      ? `${c.title}. Blocks ${fmt(shares.from_height)}–${fmt(shares.to_height)}: ${fmt(shares.not_collected)} by pools none of our feeds pay, ${fmt(shares.unidentified)} by unidentified pools.`
                      : c.key === "share" && sharesError ? sharesError : c.title}>
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sorted.map(r => {
                  const k = rowKeyOf(r);
                  const setK = setKey(r.merkle_branches);
                  const kind = kinds.get(k) ?? "tip";
                  return (
                    <React.Fragment key={k}>
                      <LiveTableRow
                        row={r}
                        rowKey={k}
                        base={r.connection ? baseRows.get(r.pool_name) : undefined}
                        letter={r.connection ?? letters.get(r.pool_name)}
                        burst={r.connection ? undefined : burstsByPool?.[r.pool_name]}
                        columns={columns}
                        share={byFeed?.get(r.pool_name)}
                        shareWindow={shareWindow}
                        maxShare={maxShare}
                        parent={kind}
                        firstMs={firstMs}
                        setFeeds={kind === "prev" ? undefined : sets.get(setK)}
                        setSlot={kind === "prev" ? undefined : slots.get(setK)}
                        selected={selected === k}
                        highlight={!!hoverSet && hoverSet === setK && kind !== "prev"}
                        onSelect={select}
                        onHoverSet={setHoverSet}
                      />
                      {!wide && selected === k && (
                        <tr className={s.inlineRow}>
                          <td colSpan={colSpan}>
                            <div className={s.inlineBox} style={{ width: wrapWidth ? wrapWidth - 2 : undefined }}>{detail}</div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
            {empty && (
              <div className={s.empty} role="status">
                {loading ? <><b>Loading templates…</b>The latest template of every pool appears here.</>
                  : allPools.length > 0 && hiddenPools.size >= allPools.length ? <><b>All pools are filtered out</b>Change the Feeds filter at the top to see them.</>
                  : hiddenPools.size > 0 ? <><b>No templates from the selected pools yet</b>Waiting for them, or change the Feeds filter.</>
                  : <><b>Waiting for templates</b>Rows appear as pools send work.</>}
              </div>
            )}
          </div>
          {sharesError && !shares && <div className={s.note}>{sharesError}</div>}
        </section>

        {wide && selRow && (
          <aside className={`${s.card} ${s.side}`} ref={sideRef} aria-label="Selected template">
            {detail}
          </aside>
        )}
        <svg className={s.wedge} ref={wedgeRef} aria-hidden="true" style={{ display: "none" }}>
          <path data-f="" className={s.wf} />
          <path data-e="" className={s.we} />
        </svg>
      </div>

      <div className={c.row}>
        <CooperateCard />
        <SameSetsCard data={sameSetsData} hoverSet={hoverSet} onHoverSet={setHoverSet} />
      </div>
    </main>
  );
}
