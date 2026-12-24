"use client";

import React, { useCallback, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import CompactBlocksStrip from "./BlocksStrip";
import BlockTimeline from "./BlockTimeline";
import BlockForkLanes from "./BlockForkLanes";
import BlockRawList from "./BlockRawList";
import BlockCoinbase from "./BlockCoinbase";
import {
  useBlockCoinbase, useBlockCredits, useBlockTemplateMatches, useFeedShares, useHeightDigest, useHeightTemplateRows, useTemplateProviders,
} from "@/visuals/framework/data";
import { blockSetKey, compactSpan, epochOf, findingLines, hasFork, shortSpan, zeroFromRows } from "@/lib/blockPage";
import { blockArrivalMs } from "@/lib/blockArrival";
import { connectionDetailLine, matchesByPool, type BlockMatches, type CoinbaseFit, type StaleBlockMatches } from "@/lib/blockTemplateMatches";
import type { BlockBuilderCredit, BlockCredit } from "@/lib/blockProviders";
import { creditText } from "@/lib/creditWords";
import type { HeightDigest } from "@/lib/heightDigest";
import { InfoTip } from "@/components/TouchTooltip";
import { tipAttrs } from "@/lib/touchTooltip";
import { usePerfGate } from "@/lib/perfReady";
import h from "./home/Home.module.css";
import b from "./BlockPage.module.css";

// The Block page (#459, #478; mockup docs/design/redesign/block-simple.html, app/height/[height]/page.tsx). Top to
// bottom: the chain around this height; the block's heading; the timeline of the height's templates beside the block's
// facts and the template that became it; findings (only when there are some); the block's own coinbase, decoded; the
// fork's timeline (only at a fork); every template, raw. Data only through visuals/framework/data.ts;
// docs/methodology.md, "The Block page".

const fmt = (n: number) => n.toLocaleString("en-US");
const BTC = "#f7931a";
const CLOCKS = "Our template collectors and our node are different machines; their clocks can differ by tens of milliseconds.";
const FIT_LINE: Record<CoinbaseFit, (pool: string) => string> = {
  coinbase: p => `its coinbase starts with ${p}'s coinbase1 and ends with its coinbase2`,
  layout: p => `its coinbase fits ${p}'s layout (the bytes between differ: per connection)`,
  merkle: () => "the coinbase isn't any matched template's: the transaction set only",
};

function mb(bytes: number): string {
  return bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(2)} MB` : `${fmt(Math.round(bytes / 1000))} kB`;
}

const identified = (by: "address" | "tag" | null) =>
  by === "address" ? "an output address" : by === "tag" ? "a coinbase tag" : "nothing we know";

function Heading({ height, digest, credit }: { height: number; digest: HeightDigest | null; credit: BlockCredit | undefined }) {
  const blk = digest?.block ?? null;
  const ep = epochOf(height);
  const prov = creditText(credit);
  const stale = digest?.parents.filter(p => p.kind === "stale") ?? [];
  return (
    <header className={b.head}>
      <h1>Block {fmt(height)}</h1>
      <span className={b.facts}>
        {blk ? (
          <InfoTip text={blk.pool ? `Identified by ${identified(blk.identified_by)} in its coinbase: inferred.` : "The coinbase names no pool we know."}>
            <b>{blk.pool ?? "an unidentified pool"}</b>
          </InfoTip>
        ) : digest && <span>{digest.state === "mined" ? "No block stored at this height" : "Not mined yet"}</span>}
        {prov && <InfoTip text={prov.title}>built by <b>{prov.text}</b></InfoTip>}
        {blk?.transactions != null && <span>{fmt(blk.transactions)} transactions</span>}
        {blk?.size != null && <span>{mb(blk.size)}</span>}
        {digest?.duration_ms != null && blk && (
          <InfoTip text="Between blocks reaching our node (one machine's clock)"><b>{compactSpan(digest.duration_ms)}</b> after {fmt(height - 1)}</InfoTip>
        )}
        <span>epoch {fmt(ep.epoch)}, block {fmt(ep.block)} of 2,016</span>
        {stale.length > 0 && digest?.links.forks && (
          <span><Link href={digest.links.forks}>{stale.length === 1 ? "a stale block" : `${stale.length} stale blocks`} at {fmt(height - 1)}</Link></span>
        )}
      </span>
    </header>
  );
}

function BlockFacts({ height, digest, error }: { height: number; digest: HeightDigest | null; error: string | null }) {
  const blk = digest?.block ?? null;
  const ep = epochOf(height);
  const [copied, setCopied] = useState(false);
  const copy = useCallback((hash: string) => {
    navigator.clipboard?.writeText(hash).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200); }, () => {});
  }, []);
  const rows: [string, React.ReactNode, string?][] = blk ? [
    ["mined by", blk.pool ?? "unidentified", blk.pool ? "inferred from its coinbase" : undefined],
    ["identified by", blk.identified_by ?? "–", "what in its coinbase named the pool (inferred)"],
    ["transactions", blk.transactions != null ? fmt(blk.transactions) : "–"],
    ["size", blk.size != null ? mb(blk.size) : "–"],
    ["weight", blk.weight != null ? fmt(blk.weight) : "–"],
    [`after ${fmt(height - 1)}`, digest?.duration_ms != null ? compactSpan(digest.duration_ms) : "–", "between blocks reaching our node (one machine's clock)"],
    ["epoch", `${fmt(ep.epoch)} · ${fmt(ep.block)} of 2,016`],
    ["hash", (
      <span key="hash" className="inline-flex items-center">
        <button type="button" className={b.hash} onClick={() => copy(blk.hash)} title={`Copy full block hash ${blk.hash}`}>
          {copied ? "copied" : `…${blk.hash.slice(-8)}`}
        </button>
        <InfoTip iconOnly label="Full block hash" text={blk.hash} />
      </span>
    )],
  ] : [];
  return (
    <section className={`${h.card} ${b.tile}`} aria-label="Block">
      <div className={h.cardHead}><h2>Block</h2></div>
      {blk ? (
        <div className={b.kv}>
          {rows.map(([k, v, t]) => <div key={k} className={b.kvr}><span>{t ? <InfoTip text={t}>{k}</InfoTip> : k}</span><span>{v}</span></div>)}
        </div>
      ) : <p className={h.note}>{!digest ? error ?? "Loading…" : digest.state === "mined" ? "No block stored at this height." : "Not mined yet."}</p>}
    </section>
  );
}

function Matched({ block, credit, accent = BTC }: {
  block: BlockMatches; credit: BlockCredit | BlockBuilderCredit | undefined; accent?: string;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  // receive times as received, like the timeline beside it
  const rows = matchesByPool(block.matches, false);
  const first = rows[0];
  const lead = block.seen_ms !== null && first && first.t_ms !== null ? block.seen_ms - first.t_ms : null;
  const best = rows.find(r => r.coinbase === "coinbase") ?? rows.find(r => r.coinbase === "layout") ?? rows.find(r => r.coinbase === "merkle");
  const prov = creditText(credit);
  const conns = (r: (typeof rows)[number]) => r.connections.map(m => m.connection).join(" ");
  const toggle = (pool: string) => setExpanded(prev => {
    const next = new Set(prev);
    if (next.has(pool)) next.delete(pool);
    else next.add(pool);
    return next;
  });
  return (
    <div className={b.match}>
      <div className={b.leadRow} {...tipAttrs(`When the block's transaction set first reached one of our collectors, before the block reached our node. ${CLOCKS}`)}>
        <span className={b.big} style={{ color: accent }}>{lead === null ? "–" : lead >= 0 ? `−${shortSpan(lead)}` : "after"}</span>
        <span className={h.dim}>{lead === null ? "no arrival time" : lead >= 0 ? "before the block reached us" : "the block reached us first"}</span>
      </div>
      {rows.map((r, i) => {
        const isOpen = expanded.has(r.pool);
        const lines = r.connections.map(m => connectionDetailLine(m, false, { utcSuffix: true }));
        return (
          <div key={r.pool} className={i === 0 ? b.feedLine : `${b.feedLine} ${b.also}`}>
            <button
              type="button"
              className={b.feedBtn}
              aria-expanded={isOpen}
              onClick={() => toggle(r.pool)}
              title={lines.join("\n")}
            >
              <i style={{ background: accent }} />
              <span>{r.pool}</span>{" "}
              <span className={h.dim}>· connection{r.connections.length === 1 ? "" : "s"} {conns(r)}</span>
              {i > 0 && block.seen_ms !== null && r.t_ms !== null && <span className={h.dim}> · −{shortSpan(block.seen_ms - r.t_ms)}</span>}
              <span aria-hidden="true" className={b.feedCaret}>{isOpen ? "▾" : "▸"}</span>
            </button>
            {isOpen && (
              <ul className={b.connList}>
                {r.connections.map((m, j) => (
                  <li key={m.connection} className={b.connItem}>{lines[j]}</li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
      <div className={b.sub}>
        <InfoTip text="A matching set identifies the template's transactions, not who mined the block: unrelated feeds can carry the same set.">
          the block&apos;s transactions match {rows.length === 1 ? `${first.pool}'s template` : `templates of ${rows.length} feeds`} exactly (verified)
        </InfoTip>
        {best?.coinbase ? `; ${FIT_LINE[best.coinbase](best.pool)}` : "; the block's coinbase bytes aren't stored"}
        {prov && <><br /><InfoTip text={prov.title}>template provider: {prov.text}</InfoTip></>}
      </div>
    </div>
  );
}

function Winner({ height, blocks, staleBlocks, error, credit }: {
  height: number; blocks: BlockMatches[] | null; staleBlocks: StaleBlockMatches[] | null;
  error: string | null; credit: BlockCredit | undefined;
}) {
  return (
    <section className={`${h.card} ${b.tile}`} aria-label="Template that became the block">
      <div className={h.cardHead}><h2>Template that became the block</h2></div>
      {!blocks ? <p className={h.note}>{error ?? "Loading…"}</p>
        : blocks.length === 0 ? <p className={h.note}>No block stored at this height.</p>
        : blocks.map(blk => (
          <div key={blk.hash}>
            {blocks.length > 1 && <p className={`${h.note} ${b.mono}`} {...tipAttrs(blk.hash)}>block …{blk.hash.slice(-12)}</p>}
            {blk.state === "verified" ? <Matched block={blk} credit={credit} />
              : blk.state === "unknown" ? <p className={h.note}>Not checked yet: this block&apos;s merkle path isn&apos;t stored.</p>
              : blk.state === "empty_block" ? <p className={h.note}>Empty block: any empty template has its transactions, so nothing is proven.</p>
              : (
                <p className={h.note} {...tipAttrs("the pool isn't one we collect, the job was never sent to our connections, or our collection had a gap")}>
                  No stored template has this block&apos;s transactions.
                  {blk.closest && <><br /><span className={h.dim}>Closest: the first {fmt(blk.closest.transactions)} transactions agree, in templates from {blk.closest.pools.join(", ")}.</span></>}
                </p>
              )}
          </div>
        ))}
      {staleBlocks && staleBlocks.length > 0 && (
        <div className={b.staleSection}>
          <div className={b.staleTitle}>
            {staleBlocks.length === 1 ? `Stale block at ${fmt(height)} (lost race)` : `${staleBlocks.length} stale blocks at ${fmt(height)} (lost race)`}
          </div>
          {staleBlocks.map(sb => {
            const prov = creditText(sb.credit);
            return (
              <div key={sb.hash} className={b.staleEntry}>
                <div className={b.staleHead}>
                  <i style={{ background: "var(--sw-muted)" }} />
                  <span>{sb.pool ?? (sb.full_block ? "unidentified pool" : "header only")}</span>
                  <span className={`${h.dim} ${b.mono}`} {...tipAttrs(sb.hash)}>…{sb.hash.slice(-8)}</span>
                  {prov && <InfoTip text={prov.title} className={h.dim}>· {prov.text}</InfoTip>}
                </div>
                {sb.state === "verified" ? <Matched block={sb} credit={sb.credit} accent="var(--sw-muted)" />
                  : !sb.full_block && !sb.transactions_known ? (
                    <p className={h.note}>Header only: full block unavailable (not stored by our node or the public dataset), so no template match can be checked.</p>
                  )
                  : sb.state === "unknown" ? <p className={h.note}>Not checked yet: this stale block&apos;s merkle path isn&apos;t stored.</p>
                  : sb.state === "empty_block" ? <p className={h.note}>Empty block: any empty template has its transactions, so nothing is proven.</p>
                  : (
                    <p className={h.note} {...tipAttrs("the pool isn't one we collect, the job was never sent to our connections, or our collection had a gap")}>
                      No stored template has this stale block&apos;s transactions.
                      {sb.closest && <><br /><span className={h.dim}>Closest: the first {fmt(sb.closest.transactions)} transactions agree, in templates from {sb.closest.pools.join(", ")}.</span></>}
                    </p>
                  )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function Findings({ digest }: { digest: HeightDigest }) {
  const lines = useMemo(() => findingLines(digest), [digest]);
  if (lines.length === 0) return null;
  return (
    <section className={`${h.card} ${b.findings}`} aria-label="Findings">
      <div className={h.cardHead}>
        <h2>Findings</h2>
        <InfoTip iconOnly label="About findings" text="Stored block findings, rare mid-height template changes (coinbase tag, payout outputs, block version; observed per connection), and departures from the 20 heights before (modelled thresholds, observed numbers)" />
      </div>
      <div className={b.flist}>
        {lines.map((l, i) => (
          <div key={i} className={b.fitem}>
            <div><span className={b.fdot}>●</span> {l.text}</div>
            <div className={b.fdetail}>{l.detail}</div>
          </div>
        ))}
      </div>
    </section>
  );
}

export default function BlockPage({ height }: { height: number }) {
  const router = useRouter();
  const { digest, error } = useHeightDigest(height);
  const heights = useMemo(() => [height], [height]);
  const { credits, loading: creditsLoading } = useBlockCredits(heights);
  const credit = credits.get(height);
  const { shares, byFeed, error: sharesError } = useFeedShares();
  const providers = useTemplateProviders();
  const { rows, loading, settled: rowsSettled, error: rowsError } = useHeightTemplateRows(height);
  const { blocks, staleBlocks, error: matchError } = useBlockTemplateMatches(height);
  const coinbase = useBlockCoinbase(height);
  usePerfGate(
    "block-page",
    (digest !== null || error !== null) &&
      !creditsLoading &&
      (shares !== null || sharesError !== null) &&
      (providers.data !== null || providers.missing || providers.error !== null) &&
      rowsSettled &&
      (blocks !== null || matchError !== null) &&
      (coinbase.blocks !== null || coinbase.error !== null),
    { page: true },
  );
  const onBlockClick = useCallback((x: number) => router.push(x > 0 ? `/height/${x}` : "/"), [router]);
  const blockSeenMs = blockArrivalMs(digest?.block);
  // the timeline's zero as received; an API without it: from the height's templates
  const zeroMs = useMemo(() => (!digest ? null : digest.first_template_ms !== undefined ? digest.first_template_ms : zeroFromRows(digest, rows)),
    [digest, rows]);
  // the active chain's block's verified set among the rows (the list's ◆)
  const blockSet = useMemo(() => {
    const blk = blocks?.find(x => x.hash === digest?.block?.hash) ?? (blocks?.length === 1 ? blocks[0] : undefined);
    if (!blk || blk.state !== "verified") return null;
    return blockSetKey(rows, blk.matches.filter(m => m.timing).map(m => ({ feed: m.pool, us: Number(m.first_us) })));
  }, [blocks, digest, rows]);

  return (
    <main className={`${h.page} font-ui text-sw-text`}>
      <div className={h.chain}>
        <CompactBlocksStrip onBlockClick={onBlockClick} selectedBlockHeight={height} tall bare />
      </div>
      <Heading height={height} digest={digest} credit={credit} />
      <div className={b.main}>
        <BlockTimeline height={height} digest={digest} error={error} zeroMs={zeroMs} byFeed={byFeed}
          columns={providers.data?.columns ?? null} />
        <div className={b.right}>
          <BlockFacts height={height} digest={digest} error={error} />
          <Winner height={height} blocks={blocks} staleBlocks={staleBlocks} error={matchError} credit={credit} />
        </div>
      </div>
      {digest && <Findings digest={digest} />}
      <BlockCoinbase height={height} blocks={coinbase.blocks} error={coinbase.error} activeHash={digest?.block?.hash ?? null}
        rows={rows} matches={blocks} ntime={digest?.block ? Math.floor(digest.block.time_ms / 1000) : undefined} />
      {digest && hasFork(digest) && <BlockForkLanes height={height} digest={digest} zeroMs={zeroMs} forksHref={digest.links.forks ?? null} />}
      <BlockRawList height={height} rows={rows} loading={loading} error={rowsError} blockSeenMs={blockSeenMs} blockSet={blockSet} />
    </main>
  );
}
