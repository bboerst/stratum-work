"use client";

import React, { memo, useCallback, useMemo, useRef, useState } from "react";
import { useStreamStatus } from "@/lib/DataStreamContext";
import { usePoolFilter } from "../PoolFilterContext";
import { usePoolAddresses } from "@/visuals/framework/data";
import { assignSetSlots, feedsBySet, setKey, slotColour } from "@/lib/liveTable";
import { rawRow, rawTemplates, type RawMode, type RawRow } from "@/lib/blockPage";
import type { SortedRow } from "@/types/tableTypes";
import TemplateDetail from "./TemplateDetail";
import { InfoTip } from "@/components/TouchTooltip";
import { tipAttrs } from "@/lib/touchTooltip";
import h from "./home/Home.module.css";
import b from "./BlockPage.module.css";

// The Block page's raw list (#478; mockup docs/design/redesign/block-simple.html): every template stored for the
// height, one row each, oldest first as received; no grouping, no rollups. The ⋯ menu picks every template, each
// feed's first or each feed's last, and every connection's templates; the Feeds filter applies. A row opens its
// template under it.

const fmt = (n: number) => n.toLocaleString("en-US");
const BTC = "#f7931a";
/** Rows drawn until "show all". */
const FIRST = 60;
const MODES: { value: RawMode; label: string }[] = [
  { value: "all", label: "every template" },
  { value: "first", label: "first per feed" },
  { value: "last", label: "last per feed (before the block)" },
];
/** rawRow per template, kept (a busy height lists thousands; each decodes its coinbase). */
const cache = new WeakMap<SortedRow, RawRow>();
function rawOf(r: SortedRow): RawRow {
  let x = cache.get(r);
  if (!x) { x = rawRow(r); cache.set(r, x); }
  return x;
}
const rowKeyOf = (r: SortedRow) => `${r.pool_name}\0${r.source_id ?? ""}\0${r.raw_timestamp}\0${r.job_id ?? ""}\0${(r.conns ?? []).join("")}`;

interface Props {
  height: number;
  rows: readonly SortedRow[];
  loading: boolean;
  error: string | null;
  blockSeenMs: number | null;
  /** The block's verified transaction set among the rows (blockSetKey); its rows get the ◆. */
  blockSet: string | null;
}

function BlockRawList({ height, rows, loading, error, blockSeenMs, blockSet }: Props) {
  const { allConnections, setAllConnections } = useStreamStatus();
  const { hiddenPools } = usePoolFilter();
  const poolAddresses = usePoolAddresses();
  const [mode, setMode] = useState<RawMode>("all");
  const [all, setAll] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const menu = useRef<HTMLDetailsElement>(null);

  const list = useMemo(() => rawTemplates(rows, mode, blockSeenMs), [rows, mode, blockSeenMs]);
  // a set two or more feeds sent (identical, non-empty) gets a set colour, over every template of the height
  const sets = useMemo(() => feedsBySet(rows, height, true), [rows, height]);
  const slots = useMemo(() => assignSetSlots(null, sets).slots, [sets]);
  // the parent most of the height's templates build on: a template on another one opens as "other"
  const mainParent = useMemo(() => {
    const n = new Map<string, number>();
    for (const r of rows) n.set(r.prev_hash, (n.get(r.prev_hash) ?? 0) + 1);
    let best = "", most = -1;
    for (const [p, c] of n) if (c > most) { best = p; most = c; }
    return best;
  }, [rows]);
  const shown = all ? list : list.slice(0, FIRST);
  const choose = (m: RawMode) => { setMode(m); if (menu.current) menu.current.open = false; };
  const select = useCallback((k: string) => setSelected(p => (p === k ? null : k)), []);
  const COLS = allConnections ? 12 : 11;

  return (
    <section className={`${h.card} ${b.rawCard}`} aria-label={`Templates for ${fmt(height)}`}>
      <div className={h.cardHead}>
        <h2>
          Templates for {fmt(height)}{" "}
          <span className={`${h.dim} ${b.small}`} style={{ fontWeight: 400 }}>
            {fmt(list.length)}{mode === "all" ? ", as received" : mode === "first" ? ", first per feed" : ", last per feed"}
            {allConnections ? ", every connection" : ""}
            {hiddenPools.size > 0 ? ` · ${hiddenPools.size} hidden by the Feeds filter` : ""}
          </span>
        </h2>
        <span className={h.hd}>
          <details className={h.menu} ref={menu}>
            <summary title="List options" aria-label="List options">
              <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
                <circle cx="2.5" cy="7" r="1.25" /><circle cx="7" cy="7" r="1.25" /><circle cx="11.5" cy="7" r="1.25" />
              </svg>
            </summary>
            <div className={h.pop}>
              <div className={h.ph}>show</div>
              {MODES.map(m => (
                <label key={m.value}><input type="radio" name="block-raw-mode" checked={mode === m.value} onChange={() => choose(m.value)} /> {m.label}</label>
              ))}
              <div className={h.ph} style={{ marginTop: 8 }}>connections</div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <label>
                  <input type="checkbox" checked={allConnections} onChange={() => setAllConnections(!allConnections)} /> every connection
                </label>
                <InfoTip iconOnly label="About every connection" text="Every connection's templates: a feed's other connections can carry work the first one doesn't (exact copies once)" />
              </div>
            </div>
          </details>
        </span>
      </div>
      <div className={b.rawWrap}>
        <table className={b.raw}>
          <thead>
            <tr>
              <th><InfoTip text="When our collector received it (UTC), not latency adjusted">received utc</InfoTip></th>
              <th>feed</th>
              {allConnections && <th><InfoTip text="Our connection(s) that received an exact copy, earliest first">conn</InfoTip></th>}
              <th><InfoTip text="The parent it builds on (display order)">prev_hash</InfoTip></th>
              <th>version</th>
              <th>nbits</th>
              <th><InfoTip text="As sent (hex); open a row for the decoded UTC time">ntime</InfoTip></th>
              <th>clean_jobs</th>
              <th className={h.num}><InfoTip text="Every coinbase output added up (not minus the subsidy)">coinbase out btc</InfoTip></th>
              <th>coinbase tag</th>
              <th className={h.num}><InfoTip text="Merkle branches">branches</InfoTip></th>
              <th><InfoTip text="A colour: two or more feeds sent this identical transaction set at this height (exact match of every merkle branch). Open a row for its branches.">transaction set</InfoTip></th>
            </tr>
          </thead>
          <tbody>
            {shown.map(r => {
              const k = rowKeyOf(r);
              const x = rawOf(r);
              const slot = x.set ? slots.get(x.set) : undefined;
              const colour = slotColour(slot);
              const isBlock = blockSet !== null && x.set === blockSet;
              return (
                <React.Fragment key={k}>
                  <tr className={selected === k ? b.sel : undefined} tabIndex={0} onClick={() => select(k)}
                    onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(k); } }}>
                    <td className={h.dim}>{x.utc}</td>
                    <td>
                      {x.feed}
                      {isBlock && (
                        <InfoTip text="This template carried exactly the block's transactions (verified)" underline={false}>
                          <span style={{ color: BTC }}> ◆</span>
                        </InfoTip>
                      )}
                    </td>
                    {allConnections && <td className={h.dim}>{x.conns.length ? <>{x.conns[0]}{x.conns.length > 1 && <span className={b.faint}> {x.conns.slice(1).join(" ")}</span>}</> : "–"}</td>}
                    <td className={h.dim} {...tipAttrs(x.prevHash)}>…{x.prevHash.slice(-8)}</td>
                    <td className={h.dim}>{x.version}</td>
                    <td className={h.dim}>{x.nbits}</td>
                    <td {...tipAttrs(x.ntimeUtc ?? undefined)}>{x.ntime}</td>
                    <td className={h.dim}>{x.cleanJobs ? "true" : "false"}</td>
                    <td className={h.num}>{x.outputBtc ?? "?"}</td>
                    <td className={b.tagc} {...tipAttrs(x.tag || undefined)}>{x.tag}</td>
                    <td className={h.num}>{x.branches || <span className={h.dim}>0</span>}</td>
                    <td>
                      {x.set ? (
                        <span className={b.setc} {...tipAttrs(colour ? `the identical set as ${(sets.get(x.set) ?? []).filter(f => f !== x.feed).join(", ")}` : "a set no other feed sent at this height")}>
                          <i className={colour ? undefined : b.solo} style={colour ? { background: colour } : undefined} />
                          {/* no branch text: the first branch is the same in nearly every template (the first transaction), so it
                              looks like one set; the box is the exact comparison, the branches are in the row's detail */}
                          <span className={h.dim}>{colour ? "shared" : "own"}</span>
                        </span>
                      ) : <span className={h.dim}>empty</span>}
                    </td>
                  </tr>
                  {selected === k && (
                    <tr className={b.detailRow}>
                      <td colSpan={COLS}>
                        <div className={b.detailBox}>
                          <TemplateDetail row={r} height={height} parent={r.prev_hash === mainParent ? "tip" : "other"} share={undefined} shareWindow={null}
                            setFeeds={sets.get(setKey(r.merkle_branches))} setSlot={slot} poolAddresses={poolAddresses}
                            onClose={() => setSelected(null)} context="block" />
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
          <p className={h.note} role="status">
            {loading ? "Loading templates…" : error ? `Couldn't load the templates: ${error}` : "No templates for this height (none were collected, or the Feeds filter hides them)."}
          </p>
        )}
      </div>
      {!all && list.length > FIRST && (
        <button type="button" className={b.showAll} onClick={() => setAll(true)}>show all {fmt(list.length)} templates ›</button>
      )}
    </section>
  );
}

export default memo(BlockRawList);
