"use client";

import React, { memo, useState } from "react";
import { Zap } from "lucide-react";
import type { SortedRow } from "@/types/tableTypes";
import type { FeedShare } from "@/lib/feedShares";
import { EMPTY_TEMPLATE } from "@/utils/bitcoinUtils";
import { formatPrevBlockHash, formatTimeReceived } from "@/utils/formatters";
import { childTitle, feeRateChildOf } from "@/lib/txFeeRates";
import type { PoolBurst } from "@/lib/useDataStream";
import { receivedMs, setKey, setNote, sinceFirst, slotColour, txRange, txUpperBound } from "@/lib/liveTable";
import type { ColumnKey } from "./liveColumns";
import s from "./LiveTable.module.css";

const fmt = (n: number) => n.toLocaleString("en-US");
export const pct = (blocks: number, of: number) => `${((blocks / of) * 100).toFixed(1)}%`;

/** Where a row's parent stands: the block most current-height rows build on, an older height, or another block. */
export type ParentKind = "tip" | "prev" | "other";

/** "0000…3a7f2c": a block hash short enough for a cell. */
export const shortHash = (h: string) => (h.length > 12 ? `${h.slice(0, 4)}…${h.slice(-6)}` : h);

// a pool's name and the pool its templates pay are the same pool when they differ only in case, spaces or punctuation
const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
export const paysOther = (feed: string, pool: string | null) => !!pool && norm(feed) !== norm(pool);

/** A transaction count bound: "≤ 4,096 tx", or "coinbase only" for an empty template. */
export function txBound(branches: number): string {
  return branches > 0 ? `≤ ${fmt(txUpperBound(branches))} tx` : "coinbase only";
}
export function txBoundTitle(branches: number): string {
  if (branches <= 0) return "Empty template: the coinbase alone, no transactions to compare.";
  const [lo, hi] = txRange(branches);
  return `${branches} merkle branches: ${fmt(lo)} to ${fmt(hi)} transactions, coinbase included. A template doesn't carry the exact count.`;
}

export function shareTitle(feed: string, share: FeedShare | undefined, window: { blocks: number; from: number; to: number } | null): string {
  if (!window) return "Share of the last 2,016 blocks: loading";
  const range = `${fmt(window.from)}–${fmt(window.to)}`;
  if (!share) return `${feed}: no transaction sets counted for it in blocks ${range}, so no share yet.`;
  if (!share.pool) return `${feed}'s templates pay no identified pool, so its blocks can't be counted.`;
  const paid = share.paid_fraction < 0.995 ? ` (in ${Math.round(share.paid_fraction * 100)}% of its transaction sets)` : "";
  const foreign = share.foreign_sets
    ? ` Left out ${fmt(share.foreign_sets)} transaction sets whose coinbase paid another pool${
        share.foreign_episodes?.length
          ? ` (${share.foreign_episodes.length} ${share.foreign_episodes.length === 1 ? "episode" : "episodes"})`
          : ""
      }.`
    : "";
  return `${feed}'s templates pay ${share.pool}${paid}. ${share.pool} mined ${fmt(share.blocks ?? 0)} of the last ${fmt(window.blocks)} blocks (${range}). Inferred: the feed is joined to that pool by what its templates pay; both pools are identified from coinbase addresses and tags.${foreign}`;
}

export interface LiveRowProps {
  row: SortedRow;
  /** Another connection's extra row: its pool's row, so equal cells are left blank. */
  base?: SortedRow;
  letter?: string;
  burst?: PoolBurst;
  columns: Readonly<Record<ColumnKey, boolean>>;
  share: FeedShare | undefined;
  shareWindow: { blocks: number; from: number; to: number } | null;
  maxShare: number;
  parent: ParentKind;
  firstMs: number | null;
  /** Feeds whose current template has this row's set (this one included). */
  setFeeds: readonly string[] | undefined;
  /** The set's colour slot (assignSetSlots); none for a set only one feed carries, or past the slots. */
  setSlot?: number;
  selected: boolean;
  highlight: boolean;
  onSelect: (key: string) => void;
  onHoverSet: (key: string | null) => void;
  rowKey: string;
  /** What `setFeeds` covers: the current height's latest templates (Home) or the templates listed (Block page). */
  setScope?: "now" | "list";
}

/** A text bar (the terminal look, #448): `width` cells, filled in proportion. */
const textBar = (fraction: number, width: number) => {
  const n = Math.max(0, Math.min(width, Math.round(fraction * width)));
  return "█".repeat(n) + "░".repeat(width - n);
};

function LiveTableRow({
  row, base, letter, burst, columns, share, shareWindow, maxShare, parent, firstMs, setFeeds, setSlot, selected, highlight,
  onSelect, onHoverSet, rowKey, setScope = "now",
}: LiveRowProps) {
  const extra = row.connection !== undefined;
  const same = (a: unknown, b: unknown) => !!base && JSON.stringify(a) === JSON.stringify(b);
  const branches = row.merkle_branches?.length ?? 0;
  const key = setKey(row.merkle_branches);
  const colour = slotColour(setSlot);
  const prevHash = formatPrevBlockHash(row.prev_hash);
  const ms = receivedMs(row);
  const fee = row.feeRateComputed;
  const child = typeof fee === "number" ? feeRateChildOf(row.first_transaction) : null;
  // a brief background change when the pool sends a new template (the mockup's row flash). It alternates between two
  // identical animations, so a new template restarts it without a forced reflow; none on the first render.
  const templateId = `${row.raw_timestamp}|${row.job_id ?? ""}|${row.height}`;
  const [seen, setSeen] = useState(templateId);
  const [flashes, setFlashes] = useState(0);
  if (seen !== templateId) { setSeen(templateId); setFlashes(n => n + 1); }
  const flash = flashes === 0 ? null : flashes % 2 ? s.flashA : s.flashB;
  const cls = [s.r, selected && s.sel, highlight && s.hl, parent === "prev" && s.old, extra && s.extra, flash].filter(Boolean).join(" ");
  const blank = <td />;

  return (
    <tr
      className={cls}
      tabIndex={0}
      aria-selected={selected}
      data-pool={row.pool_name}
      data-connection={row.connection}
      onClick={() => onSelect(rowKey)}
      onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(rowKey); } }}
    >
      <td title={extra ? `${row.pool_name}, connection ${row.connection}: its latest work matches no other connection's` : letter ? `${row.pool_name}, connection ${letter}` : row.pool_name}>
        {row.pool_name}
        {letter && <span className={s.letter}>{letter}</span>}
        {burst && (
          <span
            className={s.burst}
            title={`Burst: this pool sent templates faster than the live display shows them. ${fmt(burst.suppressed)} weren't shown live since ${new Date(burst.firstMs).toLocaleTimeString()}; all of them are stored.`}
            aria-label="Burst of templates"
            data-burst={burst.suppressed}
          >
            <Zap className="inline h-3 w-3" aria-hidden="true" />
          </span>
        )}
      </td>
      {columns.share && (extra ? blank : (
        <td title={shareTitle(row.pool_name, share, shareWindow)}>
          {share?.pool && shareWindow ? (
            <span className={s.share}>
              <span className={s.tbar} aria-hidden="true">{textBar(maxShare ? (share.blocks ?? 0) / maxShare : 0, 8)}</span>
              <span className={s.num}>{pct(share.blocks ?? 0, shareWindow.blocks)}</span>
              {paysOther(row.pool_name, share.pool) && <span className={s.via}>{share.pool}</span>}
            </span>
          ) : <span className={s.dim}>–</span>}
        </td>
      ))}
      {columns.height && (same(row.height, base?.height) ? blank : <td className={s.num}>{fmt(row.height)}</td>)}
      {columns.parent && (same(row.prev_hash, base?.prev_hash) ? blank : (
        <td title={`${parent === "other" ? "Builds on a different block from the other feeds at this height: " : parent === "prev" ? "No template for the new height yet; builds on " : "Builds on "}${prevHash}`}>
          <span className={`${s.par} ${parent === "tip" ? s.tip : parent === "prev" ? s.prev : s.other}`}>
            <span aria-hidden="true">{parent === "prev" ? "○" : "●"}</span>
            <span className={s.mono}>{shortHash(prevHash)}</span>
          </span>
        </td>
      ))}
      {columns.script && (same(row.coinbaseScriptASCII, base?.coinbaseScriptASCII) ? blank : (
        <td className={s.mono} title={row.coinbaseScriptASCII} style={{ maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis" }}>
          {row.coinbaseScriptASCII}
        </td>
      ))}
      {columns.output && (same(row.coinbaseOutputValue, base?.coinbaseOutputValue) ? blank : (
        <td className={s.num}>{isNaN(row.coinbaseOutputValue) ? "–" : (row.coinbaseOutputValue / 1e8).toFixed(4)}</td>
      ))}
      {columns.clean && (same(row.clean_jobs, base?.clean_jobs) ? blank : (
        <td title={row.clean_jobs === true || row.clean_jobs === "true" ? "Clean jobs: miners drop earlier work" : "Not a clean job: earlier work stays valid"}>
          {row.clean_jobs === true || row.clean_jobs === "true" ? <span className={s.ok}>✓</span> : <span className={s.dim}>–</span>}
        </td>
      ))}
      {columns.set && (same(row.merkle_branches, base?.merkle_branches) ? blank : (
        <td
          onMouseEnter={key ? () => onHoverSet(key) : undefined}
          onMouseLeave={key ? () => onHoverSet(null) : undefined}
          title={key ? `${setNote(setFeeds, !!colour, parent === "prev", setScope)} ${txBoundTitle(branches)}` : txBoundTitle(0)}
        >
          <span className={s.setcell}>
            <span className={s.tset} aria-hidden="true" style={colour && parent !== "prev" ? { color: colour } : undefined}>
              {key && parent !== "prev" ? (colour ? "████████" : "▁▁▁▁▁▁▁▁") : key ? "········" : "░░░░░░░░"}
            </span>
            <span className={key ? s.num : s.dim}>{txBound(branches)}</span>
          </span>
        </td>
      ))}
      {columns.first && (same(row.first_transaction, base?.first_transaction) ? blank : (
        <td title={row.first_transaction === EMPTY_TEMPLATE ? "No transactions besides the coinbase" : `First transaction ${row.first_transaction}`}>
          {row.first_transaction === EMPTY_TEMPLATE ? <span className={s.dim}>none</span> : (
            <>
              <span className={`${s.mono} ${s.dim}`}>{row.first_transaction.slice(0, 4)}…</span>{" "}
              {typeof fee === "number" ? <><span className={s.num}>{fee}</span> <span className={s.dim}>sat/vB</span></> : <span className={s.dim}>{fee || "–"}</span>}
              {child && <span className={s.dim} title={childTitle(child)}> +child</span>}
            </>
          )}
        </td>
      ))}
      {columns.version && (same(row.version, base?.version) ? blank : <td className={`${s.mono} ${s.dim}`}>{row.version}</td>)}
      {columns.nbits && (same(row.nbits, base?.nbits) ? blank : <td className={`${s.mono} ${s.dim}`}>{row.nbits || "–"}</td>)}
      {columns.ntime && (same(row.ntime, base?.ntime) ? blank : (
        <td className={`${s.mono} ${s.dim}`} title={row.ntime ? new Date(parseInt(row.ntime, 16) * 1000).toISOString() : undefined}>{row.ntime || "–"}</td>
      ))}
      {columns.mergeMining && (same(row.mergeMining, base?.mergeMining) ? blank : (
        <td title={row.mergeMining || "No merge-mining commitments"}>{row.mergeMining || <span className={s.dim}>–</span>}</td>
      ))}
      {columns.mergeMiningChange && (same(row.mergeMiningChange, base?.mergeMiningChange) ? blank : (
        <td
          className={row.mergeMiningSetChanged ? s.inferred : undefined}
          title={row.mergeMiningChange ? `${row.mergeMiningChange} (vs this pool's previous template${row.mergeMiningSetChanged ? "; the set of chains changed" : ""})` : "First template seen from this pool"}
        >
          {row.mergeMiningChange || ""}
        </td>
      ))}
      {columns.raw && (same(row.coinbaseRaw, base?.coinbaseRaw) ? blank : (
        <td className={`${s.mono} ${s.dim}`} title="The extranonce1 bytes are masked per connection (same length, not the real value)" style={{ maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis" }}>
          {row.coinbaseRaw}
        </td>
      ))}
      {columns.received && (
        <td className={`${s.num} ${s.right}`} title={row.vpn
          ? `Received ${formatTimeReceived(row.timestamp)} through a VPN connection only: its time includes the tunnel and is never compared`
          : `Received ${formatTimeReceived(row.timestamp)}; relative to the first template we received for ${fmt(row.height)}`}>
          {row.vpn ? "VPN" : sinceFirst(ms, firstMs) ?? "–"}
        </td>
      )}
    </tr>
  );
}

// Memoized: a row's props stay the same objects while its pool's template is unchanged (useTableData reuses rows), so
// a new template re-renders only its own row.
export default memo(LiveTableRow);
