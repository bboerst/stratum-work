"use client";

import React, { useEffect, useState } from "react";
import { useLatencyAdjusted } from "./TimingDisplayContext";
import {
  connectionDetailLine, FIT_LABEL, FIT_TITLE, matchesByPool, type BlockMatches, type CoinbaseFit,
} from "@/lib/blockTemplateMatches";
import { rateLimitedMessage } from "@/lib/rateLimited";

/**
 * The height page's "Winning template" (#235): which stored jobs carried exactly this block's transactions, proven by
 * the block's merkle path (/api/block-template-matches). A match identifies the job's transaction set, not who mined
 * the block, so every match is listed (same encoding for every pool) next to the block's own identification.
 */

const FIT_CLASS: Record<CoinbaseFit, string> = {
  coinbase: "bg-emerald-600 text-white dark:bg-emerald-500",
  layout: "bg-emerald-600/20 text-emerald-700 dark:text-emerald-300",
  merkle: "bg-foreground/10 text-foreground/70",
};

const fmtInt = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, w: string) => `${fmtInt(n)} ${w}${n === 1 ? "" : "s"}`;

function utc(ms: number): string {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.${p(d.getUTCMilliseconds(), 3)}`;
}

function before(ms: number): string {
  const s = ms / 1000;
  return s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${s.toFixed(s < 10 ? 2 : 1)}s`;
}

function Verified({ block, adjusted }: { block: BlockMatches; adjusted: boolean }) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const rows = matchesByPool(block.matches, adjusted);
  const colCount = block.seen_ms !== null ? 5 : 4;
  const toggle = (pool: string) => setExpanded(prev => {
    const next = new Set(prev);
    if (next.has(pool)) next.delete(pool);
    else next.add(pool);
    return next;
  });
  const detail = (r: (typeof rows)[number]) => r.connections.map(m => connectionDetailLine(m, adjusted)).join("\n");
  return (
    <div className="text-xs">
      <p className="mb-2 flex flex-wrap items-center gap-2">
        <span className="rounded-sm bg-emerald-600 px-1.5 py-0.5 font-medium text-white dark:bg-emerald-500"
          title="verified: the block's merkle path equals these templates' merkle branches, so they carried exactly its transactions">
          ✓ Verified
        </span>
        <span className="text-foreground/70">its transactions were in jobs from {plural(rows.length, "pool")}</span>
      </p>
      <table className="w-full max-w-xl text-left">
        <thead className="text-foreground/50">
          <tr>
            <th className="py-0.5 pr-2 font-normal sm:pr-3">Pool</th>
            <th className="py-0.5 pr-2 font-normal sm:pr-3" title="the first connection to receive it, then our other connections to the pool that received it">Conns</th>
            <th className="py-0.5 pr-2 font-normal sm:pr-3" title={`first received on any of its connections (UTC)${adjusted ? ", latency adjusted" : ""}`}>First</th>
            {block.seen_ms !== null && <th className="py-0.5 pr-2 font-normal sm:pr-3" title="how long before the block reached our node">Before block</th>}
            <th className="py-0.5 font-normal" title="the best fit over its connections">Coinbase</th>
          </tr>
        </thead>
        <tbody className="font-mono">
          {rows.map(r => {
            const isOpen = expanded.has(r.pool);
            return (
              <React.Fragment key={r.pool}>
                <tr
                  className="cursor-pointer border-t border-foreground/10 hover:bg-foreground/[0.03]"
                  title={detail(r)}
                  onClick={() => toggle(r.pool)}
                >
                  <td className="py-1 pr-2 font-sans sm:py-0.5 sm:pr-3">
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 text-left"
                      aria-expanded={isOpen}
                      onClick={e => { e.stopPropagation(); toggle(r.pool); }}
                    >
                      <span aria-hidden="true" className="text-[10px] text-foreground/40">{isOpen ? "▾" : "▸"}</span>
                      <span>{r.pool}</span>
                    </button>
                  </td>
                  <td className="py-1 pr-2 sm:py-0.5 sm:pr-3">
                    <span>{r.first.connection}</span>
                    {r.connections.length > 1 && <span className="text-foreground/40"> {r.connections.slice(1).map(m => m.connection).join(" ")}</span>}
                  </td>
                  <td className="py-1 pr-2 sm:py-0.5 sm:pr-3">{r.t_ms === null ? "—" : utc(r.t_ms)}</td>
                  {block.seen_ms !== null && <td className="py-1 pr-2 sm:py-0.5 sm:pr-3">{r.t_ms === null ? "—" : block.seen_ms >= r.t_ms ? before(block.seen_ms - r.t_ms) : "after"}</td>}
                  <td className="py-1 font-sans sm:py-0.5">
                    {r.coinbase
                      ? <span className={`rounded-sm px-1 ${FIT_CLASS[r.coinbase]}`} title={FIT_TITLE[r.coinbase]}>{FIT_LABEL[r.coinbase]}{r.mixed ? "*" : ""}</span>
                      : <span className="text-foreground/40" title="the block's coinbase bytes aren't stored">—</span>}
                  </td>
                </tr>
                {isOpen && (
                  <tr className="border-t border-foreground/5 bg-foreground/[0.02]">
                    <td colSpan={colCount} className="py-1.5 pl-4 pr-2 font-mono text-[11px] text-foreground/75">
                      <ul className="space-y-0.5">
                        {r.connections.map(m => (
                          <li key={m.connection} className="break-words">{connectionDetailLine(m, adjusted)}</li>
                        ))}
                      </ul>
                      <p className="mt-1 font-sans text-[11px] text-foreground/50">
                        {r.coinbase
                          ? `${FIT_LABEL[r.coinbase]}: ${FIT_TITLE[r.coinbase]}`
                          : "—: the block's coinbase bytes aren't stored"}
                      </p>
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
      {rows.some(r => r.mixed) && <p className="mt-1 text-[11px] text-foreground/50">* its connections fit differently (tap or hover the row)</p>}
      <p className="mt-2 text-[11px] text-foreground/50"
        title="unrelated pools can send the same transaction set: a match identifies the job's transactions, not who mined the block">
        Mined by {block.pool ?? "an unidentified pool"} (from its coinbase)
      </p>
      <details className="mt-2 text-[11px] text-foreground/60">
        <summary className="cursor-pointer select-none text-foreground/50 hover:text-foreground/70">
          What the columns and labels mean
        </summary>
        <dl className="mt-1.5 max-w-xl space-y-1 pl-2">
          <div><dt className="inline font-medium text-foreground/75">Verified:</dt>{" "}
            <dd className="inline">the block&apos;s merkle path equals these templates&apos; merkle branches, so they carried exactly its transactions. Unrelated pools can send the same set: a match identifies the job&apos;s transactions, not who mined the block.</dd></div>
          <div><dt className="inline font-medium text-foreground/75">Conns:</dt>{" "}
            <dd className="inline">the first connection to receive it, then our other connections to the pool that received it. Tap a row for per-connection times and counts.</dd></div>
          <div><dt className="inline font-medium text-foreground/75">First:</dt>{" "}
            <dd className="inline">first received on any of its connections (UTC){adjusted ? ", latency adjusted" : ""}.</dd></div>
          {block.seen_ms !== null && (
            <div><dt className="inline font-medium text-foreground/75">Before block:</dt>{" "}
              <dd className="inline">how long before the block reached our node.</dd></div>
          )}
          <div><dt className="inline font-medium text-foreground/75">Coinbase:</dt>{" "}
            <dd className="inline">
              best fit over its connections — <span className="font-medium text-foreground/75">coinbase</span> ({FIT_TITLE.coinbase});{" "}
              <span className="font-medium text-foreground/75">layout</span> ({FIT_TITLE.layout});{" "}
              <span className="font-medium text-foreground/75">set only</span> ({FIT_TITLE.merkle});{" "}
              <span className="font-medium text-foreground/75">—</span> (the block&apos;s coinbase bytes aren&apos;t stored).
            </dd></div>
        </dl>
      </details>
    </div>
  );
}

function Other({ block }: { block: BlockMatches }) {
  if (block.state === "unknown") return <p className="text-xs text-foreground/60">Not checked yet: this block&apos;s merkle path isn&apos;t stored.</p>;
  if (block.state === "empty_block") return <p className="text-xs text-foreground/60">Empty block: any empty template has its transactions, so nothing is proven.</p>;
  return (
    <div className="text-xs text-foreground/70">
      <p title="the pool isn't one we collect, the job was never sent to our connections, or our collection had a gap">
        No stored template has this block&apos;s transactions.
      </p>
      {block.closest && (
        <p className="mt-1 text-[11px] text-foreground/50">
          Closest: the first {plural(block.closest.transactions, "transaction")} agree, in jobs from {block.closest.pools.join(", ")}
        </p>
      )}
    </div>
  );
}

export default function BlockWinningTemplate({ height }: { height: number }) {
  // the response for one height; a height that doesn't match is still loading (no reset inside the effect)
  const [got, setGot] = useState<{ height: number; data: { blocks: BlockMatches[] } | null; limited?: string } | null>(null);
  const [adjusted] = useLatencyAdjusted("timing-chart");
  useEffect(() => {
    const ctl = new AbortController();
    fetch(`/api/block-template-matches?height=${height}`, { signal: ctl.signal })
      .then(r => {
        const limited = rateLimitedMessage(r);
        if (limited) { setGot({ height, data: null, limited }); return; }
        return (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))).then(d => setGot({ height, data: d }));
      })
      .catch(e => { if (!ctl.signal.aborted) { console.error("Error reading template matches:", e); setGot({ height, data: null }); } });
    return () => ctl.abort();
  }, [height]);
  if (!got || got.height !== height) return <div className="p-4"><div className="h-16 animate-pulse rounded-sm bg-foreground/5" /></div>;
  const data = got.data;
  if (!data) return <p className="px-6 py-4 text-xs text-foreground/60">{got.limited ?? "Template matches unavailable."}</p>;
  if (!data.blocks?.length) return <p className="px-6 py-4 text-xs text-foreground/60">No block stored at this height.</p>;
  return (
    <div className="space-y-3 px-6 py-4">
      {data.blocks.map(b => (
        <div key={b.hash}>
          {data.blocks.length > 1 && <p className="mb-1 font-mono text-[11px] text-foreground/50">{b.hash}</p>}
          {b.state === "verified" ? <Verified block={b} adjusted={adjusted} /> : <Other block={b} />}
        </div>
      ))}
    </div>
  );
}
