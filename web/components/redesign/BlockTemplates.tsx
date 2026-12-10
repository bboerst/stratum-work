"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useStreamStatus } from "@/lib/DataStreamContext";
import { useLatencyAdjusted } from "../TimingDisplayContext";
import { usePoolFilter } from "../PoolFilterContext";
import { useHeightTemplateRows, usePoolAddresses } from "@/visuals/framework/data";
import { assignSetSlots, feedsBySet, setKey } from "@/lib/liveTable";
import { changedCells, firstReceivedMs, templateList, type ListMode, type ListSort } from "@/lib/blockPage";
import { tableLatencySettingKey } from "@/utils/latencySettingKey";
import type { SortedRow } from "@/types/tableTypes";
import LiveTableRow from "./LiveTableRow";
import TemplateDetail from "./TemplateDetail";
import ColumnsMenu from "./ColumnsMenu";
import { COLUMNS, COLUMNS_STORAGE_KEY, DEFAULT_COLUMNS, readColumns, type ColumnKey } from "./liveColumns";
import s from "./LiveTable.module.css";
import b from "./BlockPage.module.css";

// The Block page's template list (#459; mockup docs/design/redesign, Block): the height's templates as the live table
// shows them (LiveTableRow), First / Last per pool / All, a pool filter, time order, and in All the cells that changed
// from the pool's previous template tinted. A row opens its template under it.

const fmt = (n: number) => n.toLocaleString("en-US");
/** Rows drawn at once; "Show more" adds this many (a busy height has thousands of templates). */
const PAGE = 200;
/** The share of the last 2,016 blocks is today's, not the block's: not offered here. */
const OMIT: readonly ColumnKey[] = ["share"];
const MODES: { value: ListMode; label: string; sub: string }[] = [
  { value: "first", label: "First per pool", sub: "each pool's first template for this height" },
  { value: "last", label: "Last per pool", sub: "each pool's last template before the block reached our node" },
  { value: "all", label: "All", sub: "every template; tinted cells changed from that pool's previous template" },
];
const SORTS: { value: ListSort; label: string }[] = [
  { value: "asc", label: "Oldest first" },
  { value: "desc", label: "Newest first" },
];
const rowKeyOf = (r: SortedRow) => `${r.pool_name}\0${r.source_id ?? ""}\0${r.raw_timestamp}\0${r.job_id ?? ""}`;

function readStorage(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}
function writeStorage(key: string, value: string) {
  try { window.localStorage.setItem(key, value); } catch { /* private mode: the choice lasts this visit */ }
}

export default function BlockTemplates({ height, blockSeenMs }: { height: number; blockSeenMs: number | null }) {
  const { rows, loading, error } = useHeightTemplateRows(height);
  const poolAddresses = usePoolAddresses();
  const { allConnections, setAllConnections } = useStreamStatus();
  const [latencyAdjusted, setLatencyAdjusted] = useLatencyAdjusted(tableLatencySettingKey(height));
  const { hiddenPools } = usePoolFilter();

  const [mode, setMode] = useState<ListMode>("first");
  const [sort, setSort] = useState<ListSort>("asc");
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const [shown, setShown] = useState(PAGE);
  const [selected, setSelected] = useState<string | null>(null);
  const [hoverSet, setHoverSet] = useState<string | null>(null);
  const [columns, setColumns] = useState<Record<ColumnKey, boolean>>(DEFAULT_COLUMNS);
  useEffect(() => {
    // the viewer's column choice from Home, read after the first render (browser storage isn't there on the server)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setColumns(readColumns(readStorage(COLUMNS_STORAGE_KEY)));
  }, []);
  const toggleColumn = (k: ColumnKey) => setColumns(prev => {
    const next = { ...prev, [k]: !prev[k] };
    writeStorage(COLUMNS_STORAGE_KEY, JSON.stringify(next));
    return next;
  });
  const cols = useMemo(() => ({ ...columns, share: false }), [columns]);
  const visibleColumns = COLUMNS.filter(c => cols[c.key]);

  const pools = useMemo(() => [...new Set(rows.map(r => r.pool_name))].sort((a, c) => a.localeCompare(c, undefined, { sensitivity: "base" })), [rows]);
  const list = useMemo(() => templateList(rows, { mode, hidden: off, sort, blockSeenMs }), [rows, mode, off, sort, blockSeenMs]);
  const changed = useMemo(() => (mode === "all" ? changedCells(rows) : null), [rows, mode]);
  const firstMs = useMemo(() => firstReceivedMs(rows), [rows]);
  // the parent most of the height's templates build on; any other is ringed amber, as on Home
  const mainParent = useMemo(() => {
    const n = new Map<string, number>();
    for (const r of rows) n.set(r.prev_hash, (n.get(r.prev_hash) ?? 0) + 1);
    let best = "", most = -1;
    for (const [p, c] of n) if (c > most) { best = p; most = c; }
    return best;
  }, [rows]);
  const sets = useMemo(() => feedsBySet(list, height, true), [list, height]);
  const slots = useMemo(() => assignSetSlots(null, sets).slots, [sets]);
  const page = list.slice(0, shown);

  const togglePool = (p: string) => setOff(prev => {
    const next = new Set(prev);
    if (next.has(p)) next.delete(p); else next.add(p);
    return next;
  });
  const allOn = off.size === 0;
  const select = useCallback((k: string) => setSelected(prev => (prev === k ? null : k)), []);
  const close = useCallback(() => setSelected(null), []);
  const sub = MODES.find(m => m.value === mode)?.sub ?? "";

  return (
    <section className={`${s.card} ${s.tableCard}`} aria-label={`Templates for ${fmt(height)}`}>
      <div className={s.chead}>
        <div className={s.title}>
          <h2>Templates for {fmt(height)}</h2>
          <span className={`${s.sub} ${b.wrapSub}`}>{sub}</span>
        </div>
        <div className={s.controls}>
          <div className={s.seg} role="group" aria-label="Which templates">
            {MODES.map(m => (
              <button key={m.value} type="button" aria-pressed={mode === m.value} onClick={() => { setMode(m.value); setShown(PAGE); }}>{m.label}</button>
            ))}
          </div>
          <ColumnsMenu
            latencyAdjusted={latencyAdjusted}
            onLatencyAdjusted={setLatencyAdjusted}
            allConnections={allConnections}
            onAllConnections={setAllConnections}
            allConnectionsTitle="Every connection's templates: a pool's other connections can carry work the first one doesn't (exact copies once)"
            columns={cols}
            onToggleColumn={toggleColumn}
            omit={OMIT}
          />
        </div>
      </div>
      <div className={b.tctl}>
        <div className={b.chips} role="group" aria-label="Pools">
          <button type="button" className={b.chip} aria-pressed={allOn} onClick={() => setOff(allOn ? new Set(pools) : new Set())}>
            {allOn ? "None" : "All pools"}
          </button>
          {pools.map(p => (
            <button key={p} type="button" className={b.chip} aria-pressed={!off.has(p)} onClick={() => togglePool(p)}>{p}</button>
          ))}
        </div>
        <div className={s.seg} role="group" aria-label="Order">
          {SORTS.map(o => <button key={o.value} type="button" aria-pressed={sort === o.value} onClick={() => setSort(o.value)}>{o.label}</button>)}
        </div>
        <span className={b.count} title={hiddenPools.size ? `${hiddenPools.size} pools are hidden by the Feeds filter at the top` : undefined}>
          {fmt(list.length)} template{list.length === 1 ? "" : "s"}
          {off.size > 0 && ` · ${off.size} pool${off.size === 1 ? "" : "s"} off`}
          {hiddenPools.size > 0 && ` · ${hiddenPools.size} hidden by the Feeds filter`}
        </span>
      </div>
      <div className={s.wrap}>
        <table className={s.tbl}>
          <thead>
            <tr>
              <th>Pool</th>
              {visibleColumns.map(c => <th key={c.key} className={c.right ? s.right : undefined} title={c.title}>{c.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {page.map(r => {
              const k = rowKeyOf(r);
              const setK = setKey(r.merkle_branches);
              return (
                <React.Fragment key={k}>
                  <LiveTableRow
                    row={r}
                    rowKey={k}
                    columns={cols}
                    share={undefined}
                    shareWindow={null}
                    maxShare={0}
                    parent={r.prev_hash === mainParent ? "tip" : "other"}
                    firstMs={firstMs}
                    setFeeds={sets.get(setK)}
                    setSlot={slots.get(setK)}
                    setScope="list"
                    selected={selected === k}
                    highlight={!!hoverSet && hoverSet === setK}
                    onSelect={select}
                    onHoverSet={setHoverSet}
                    changed={changed?.get(r)}
                  />
                  {selected === k && (
                    <tr className={s.inlineRow}>
                      <td colSpan={visibleColumns.length + 1}>
                        <div className={s.inlineBox} style={{ maxWidth: 720 }}>
                          <TemplateDetail
                            row={r}
                            height={height}
                            parent={r.prev_hash === mainParent ? "tip" : "other"}
                            share={undefined}
                            shareWindow={null}
                            setFeeds={sets.get(setK)}
                            setSlot={slots.get(setK)}
                            poolAddresses={poolAddresses}
                            onClose={close}
                            context="block"
                          />
                        </div>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
        {list.length === 0 && (
          <div className={s.empty} role="status">
            {loading ? <><b>Loading templates…</b>Every template collected for this height.</>
              : error ? <><b>Couldn&apos;t load the templates</b>{error}</>
              : rows.length > 0 ? <><b>Every pool is switched off</b>Choose pools above.</>
              : <><b>No templates for this height</b>None were collected, or every pool is hidden by the Feeds filter.</>}
          </div>
        )}
      </div>
      {list.length > shown && (
        <div className={b.more}>
          <span>Showing {fmt(shown)} of {fmt(list.length)}</span>
          <button type="button" className={s.btn} onClick={() => setShown(n => n + PAGE)}>Show {fmt(Math.min(PAGE, list.length - shown))} more</button>
          <button type="button" className={s.btn} onClick={() => setShown(list.length)}>Show all</button>
        </div>
      )}
    </section>
  );
}
