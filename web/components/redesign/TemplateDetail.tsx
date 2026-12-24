"use client";

import React from "react";
import Link from "next/link";
import type { SortedRow } from "@/types/tableTypes";
import type { FeedShare } from "@/lib/feedShares";
import type { PoolAddressMap } from "@/lib/poolAddresses";
import { poolLine, poolForAddress } from "@/lib/poolAddresses";
import { EMPTY_TEMPLATE } from "@/utils/bitcoinUtils";
import { formatPrevBlockHash, formatTimeReceived } from "@/utils/formatters";
import { childTitle, feeRateChildOf } from "@/lib/txFeeRates";
import { SET_COLOURS, setKey, slotColour, txRange, txUpperBound } from "@/lib/liveTable";
import type { PoolBurst } from "@/lib/useDataStream";
import CoinbaseScriptMap from "./CoinbaseScriptMap";
import { pct, paysOther, shareTitle, txBoundTitle, type ParentKind } from "./LiveTableRow";
import { tipAttrs } from "@/lib/touchTooltip";
import s from "./LiveTable.module.css";

const fmt = (n: number) => n.toLocaleString("en-US");
const btc = (sats: number) => (sats / 1e8).toFixed(8);

export interface TemplateDetailProps {
  row: SortedRow;
  height: number | null;
  parent: ParentKind;
  share: FeedShare | undefined;
  shareWindow: { blocks: number; from: number; to: number; notCollected: number; unidentified: number } | null;
  setFeeds: readonly string[] | undefined;
  /** The set's colour slot, as in the table's row. */
  setSlot?: number;
  poolAddresses: PoolAddressMap | null;
  burst?: PoolBurst;
  onClose: () => void;
  /** "block": a past height's template on the Block page (#459): no share of the last 2,016 blocks (that is today's,
   *  not the block's) and no link to the pool's live template page. */
  context?: "live" | "block";
}

/**
 * The selected row's template, beside the table (or under its row on a narrow screen): what the row shows in short,
 * in full, and the hovers' details for touch screens (#349). Follows the pool's latest template as it changes.
 */
function TemplateDetail({ row, height, parent, share, shareWindow, setFeeds, setSlot, poolAddresses, burst, onClose, context = "live" }: TemplateDetailProps) {
  const live = context === "live";
  const branches = row.merkle_branches?.length ?? 0;
  const key = setKey(row.merkle_branches);
  const colour = parent === "prev" ? null : slotColour(setSlot);
  const others = (setFeeds ?? []).filter(f => f !== row.pool_name);
  const prevHash = formatPrevBlockHash(row.prev_hash);
  const fee = row.feeRateComputed;
  const child = typeof fee === "number" ? feeRateChildOf(row.first_transaction) : null;
  const outputs = row.coinbase_outputs ?? [];
  const sub = parent === "prev" && height !== null ? `still on ${fmt(height - 1)}`
    : parent === "other" ? "builds on a different block from the other feeds"
    : branches === 0 ? "empty template" : row.connection ? `connection ${row.connection}` : live ? "latest template" : "template";

  return (
    <div className={s.detail} aria-label={`Template details: ${row.pool_name}`}>
      <div className={s.dhead}>
        <div>
          <h2>{row.pool_name}</h2>
          <div className={s.sub}>{sub} · {fmt(row.height)}</div>
        </div>
        <button type="button" className={s.close} onClick={onClose} aria-label="Close the details" title="Close">×</button>
      </div>

      <div className={s.stats}>
        <div className={s.stat} {...tipAttrs(txBoundTitle(branches))}>
          <div className={s.k}>Transactions</div>
          <div className={s.v}>{branches ? `≤ ${fmt(txUpperBound(branches))}` : "1"}</div>
          <div className={s.s}>{branches ? `${fmt(txRange(branches)[0])}–${fmt(txRange(branches)[1])}, from ${branches} branches` : "coinbase only"}</div>
        </div>
        <div className={s.stat}>
          <div className={s.k}>Output</div>
          <div className={s.v}>{isNaN(row.coinbaseOutputValue) ? "–" : (row.coinbaseOutputValue / 1e8).toFixed(4)}<small>BTC</small></div>
        </div>
        {live && <div className={s.stat} {...tipAttrs(shareTitle(row.pool_name, share, shareWindow))}>
          <div className={s.k}>Share</div>
          <div className={s.v}>{share?.pool && shareWindow ? pct(share.blocks ?? 0, shareWindow.blocks) : "–"}</div>
          <div className={s.s}>
            {!shareWindow ? "loading" : !share ? "no sets counted yet" : !share.pool ? "pays no identified pool"
              : paysOther(row.pool_name, share.pool) ? `pays ${share.pool}` : "last 2,016 blocks"}
          </div>
        </div>}
      </div>

      {burst && (
        <div className={`${s.sub} ${s.inferred}`} style={{ marginTop: 14, whiteSpace: "normal" }}>
          Burst: {fmt(burst.suppressed)} templates since {new Date(burst.firstMs).toLocaleTimeString()} came faster than the live display shows them; all are stored.
        </div>
      )}
      <div className={s.sameset}>
        <span
          className={`${s.setbar} ${s.lg} ${colour ? "" : !key ? s.empty : parent === "prev" ? s.none : s.solo}`}
          style={colour ? { background: colour } : undefined}
          aria-hidden="true"
        />
        <span>
          {!key ? "Coinbase only: no transaction set to compare."
            : parent === "prev" ? "A set for the previous height, not compared."
            : others.length ? <>{live ? "Same set as" : "Same set at this height as"} <b>{others.join(", ")}</b>{!colour && (setFeeds?.length ?? 0) > 1 && ` (no colour: more than ${SET_COLOURS} sets are shared now)`}</>
            : live ? "No other feed has this set now, so it has no colour." : "No other feed had this set at this height."}
        </span>
      </div>

      {/* Everything a hover in the row shows, readable on a touch screen too (#349) */}
      <div className={s.sects}>
        {live && <details>
          <summary>Share of blocks<span className={s.m}>{share?.pool ?? "–"}</span></summary>
          <div className={s.prose}>
            {shareTitle(row.pool_name, share, shareWindow)}
            {shareWindow && `\n\nOf those ${fmt(shareWindow.blocks)} blocks, ${fmt(shareWindow.notCollected)} were mined by pools none of our feeds pay, and ${fmt(shareWindow.unidentified)} by unidentified pools.`}
            {share?.foreign_episodes && share.foreign_episodes.length > 0 && (
              `\n\nLeft-out episodes (coinbase paid another pool):\n` +
              share.foreign_episodes.map(ep =>
                `• ${ep.start_height === ep.end_height ? `height ${fmt(ep.start_height)}` : `heights ${fmt(ep.start_height)}–${fmt(ep.end_height)}`}: ` +
                `${fmt(ep.sets)} sets (${fmt(ep.templates)} templates) paying ${ep.pool ?? "another pool"}`
              ).join("\n")
            )}
          </div>
        </details>}
        <details>
          <summary>Coinbase outputs<span className={s.m}>{outputs.length}</span></summary>
          <div className={s.code}>
            {outputs.length === 0 ? "No outputs decoded." : outputs.map((o, i) => {
              const pool = poolForAddress(o.address, poolAddresses);
              const what = o.address ?? (o.decodedData?.protocol ? `OP_RETURN ${o.decodedData.protocol}` : o.type === "nulldata" ? "OP_RETURN" : "unknown script");
              return (
                <div key={i}>
                  <span className={s.k}>{String(i).padEnd(3)}</span>{btc(o.value)} BTC  {what}{pool ? `  ${poolLine(pool)}` : ""}
                </div>
              );
            })}
          </div>
        </details>
        <details>
          <summary>First transaction<span className={s.m}>{typeof fee === "number" ? `${fee} sat/vB` : row.first_transaction === EMPTY_TEMPLATE ? "none" : String(fee ?? "–")}</span></summary>
          <div className={`${s.code} ${s.wrapText}`}>
            {row.first_transaction === EMPTY_TEMPLATE ? "No transactions besides the coinbase." : (
              <>
                <a href={`https://mempool.space/tx/${row.first_transaction}`} target="_blank" rel="noopener noreferrer">{row.first_transaction}</a>
                {"\n"}fee rate {typeof fee === "number" ? `${fee} sat/vB` : String(fee ?? "–")}
                {child && `\n\n${childTitle(child)}`}
              </>
            )}
          </div>
        </details>
        <details open>
          <summary>Coinbase script<span className={s.m}>{row.coinbaseScriptASCII || "–"}</span></summary>
          <CoinbaseScriptMap
            coinbase1={row.coinbase1}
            extranonce1={row.extranonce1}
            extranonce2Length={row.extranonce2_length}
            coinbase2={row.coinbase2}
            ntime={row.ntime}
          />
        </details>
        <details>
          <summary>Coinbase raw<span className={s.m}>{row.coinbaseRaw.length / 2} bytes</span></summary>
          <div className={`${s.code} ${s.wrapText}`}>
            {row.coinbaseRaw}
            {"\n\n"}
            <span className={s.k}>The extranonce1 bytes are masked per connection (same length, not the real value).</span>
          </div>
        </details>
        <details>
          <summary>Merge mining<span className={s.m}>{row.mergeMining || "none"}</span></summary>
          <div className={`${s.code} ${s.wrapText}`}>
            {row.mergeMining || "No merge-mining commitments."}
            {row.mergeMiningChange ? `\nvs this pool's previous template: ${row.mergeMiningChange}` : ""}
          </div>
        </details>
        <details>
          <summary>Header fields<span className={s.m}>parent · version · nBits · nTime</span></summary>
          <div className={`${s.code} ${s.wrapText}`}>
            <span className={s.k}>parent   </span>{prevHash}
            {"\n"}<span className={s.k}>version  </span>{row.version}
            {"\n"}<span className={s.k}>nBits    </span>{row.nbits || "–"}
            {"\n"}<span className={s.k}>nTime    </span>{row.ntime ? `${row.ntime}  ${new Date(parseInt(row.ntime, 16) * 1000).toISOString()}` : "–"}
            {"\n"}<span className={s.k}>clean    </span>{String(row.clean_jobs)}
            {"\n"}<span className={s.k}>received </span>{formatTimeReceived(row.timestamp)}
          </div>
        </details>
        <details>
          <summary>Merkle branches<span className={s.m}>{branches} hashes</span></summary>
          <div className={s.code}>
            {branches === 0 ? "None: an empty template." : row.merkle_branches.map((h, i) => (
              <div key={i}><span className={s.k}>{String(i).padStart(2, "0")}  </span>{h}</div>
            ))}
          </div>
        </details>
      </div>
      {live && !row.connection && (
        <Link className={s.dlink} href={`/template/${encodeURIComponent(row.pool_name)}`}>
          Full template page →
        </Link>
      )}
    </div>
  );
}

// Memoized: while a row is selected, the panel re-renders only when its row (or its set's feeds) changes.
export default React.memo(TemplateDetail);
