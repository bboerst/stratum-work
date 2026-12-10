"use client";

import React, { useMemo, useState } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import BlocksStrip from "../BlocksStrip";
import HeightForkTimeline from "../HeightForkTimeline";
import { useLatencyAdjusted } from "../TimingDisplayContext";
import { useBlockCredits, useBlockTemplateMatches, useHeightDigest } from "@/visuals/framework/data";
import { coverage, emptyFirst, epochOf, firstTemplates, shortSpan } from "@/lib/blockPage";
import { departure } from "@/lib/heightDigestWords";
import { matchesByPool, type BlockMatches, type CoinbaseFit } from "@/lib/blockTemplateMatches";
import type { BlockCredit } from "@/lib/blockProviders";
import type { HeightDigest } from "@/lib/heightDigest";
import { EmptyFirstBars, FirstTemplateChart, FirstTemplateLegend } from "./BlockTiming";
import BlockTemplates from "./BlockTemplates";
import s from "./LiveTable.module.css";
import b from "./BlockPage.module.css";

// The redesign's Block page (#459; mockup docs/design/redesign, Block), shown instead of today's height page with
// ENABLE_REDESIGN on (app/height/[height]/page.tsx): the block, its findings, the template that became it, time to
// first template per feed, and the height's templates. Data only through visuals/framework/data.ts; the numbers are
// the height digest's (docs/methodology.md, "Height digest" and "The Block page").

// today's timing plots, kept: loaded only when opened
const TimingPlots = dynamic(() => import("../HistoricalChartWrapper"));

const fmt = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, w: string) => `${fmt(n)} ${w}${n === 1 ? "" : "s"}`;
const CLOCKS = "Our template collectors and our node are different machines; their clocks can differ by tens of milliseconds.";
const FIT_LABEL: Record<CoinbaseFit, string> = { coinbase: "coinbase", layout: "layout", merkle: "set only" };
const FIT_TITLE: Record<CoinbaseFit, string> = {
  coinbase: "the block's coinbase starts with this template's coinbase1 and ends with its coinbase2",
  layout: "the coinbase brackets differ, but the bytes between them are exactly this template's extranonce length",
  merkle: "the same transactions; the coinbase isn't this template's",
};

function mb(bytes: number): string {
  return bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(2)} MB` : `${fmt(Math.round(bytes / 1000))} kB`;
}

/** The template provider credited with the block, from its own transaction set (lib/blockProviders.ts). */
function creditText(c: BlockCredit | undefined): { text: string; title: string } | null {
  if (!c) return null;
  switch (c.state) {
    case "provider":
    case "several":
      return {
        text: c.providers.map(p => p.name).join(" / "),
        title: `Template provider${c.providers.length > 1 ? "s" : ""} of the feeds whose templates carried exactly this block's transactions (${c.feeds.join(", ")}), as grouped in epoch ${c.epoch}. Inferred from the transaction set, not from the pool.`,
      };
    case "matched": return { text: "no provider", title: `Matched by ${c.feeds.join(", ")}, but none of them has a template provider in epoch ${c.epoch}.` };
    case "not_matched": return { text: "not matched", title: "No stored template carried this block's transactions, though a feed's templates pay its pool." };
    case "not_collected": return { text: "pool not collected", title: "No stored template carried this block's transactions, and none of our feeds' templates pay its pool." };
    case "empty": return { text: "empty block", title: "The block has no transactions besides its coinbase: every empty template matches it, proving nothing." };
    case "pending": return { text: "matching…", title: "The block's merkle path isn't stored yet." };
  }
}

function Heading({ height, digest, credit }: { height: number; digest: HeightDigest | null; credit: BlockCredit | undefined }) {
  const blk = digest?.block ?? null;
  const ep = epochOf(height);
  const prov = creditText(credit);
  const stale = digest?.parents.filter(p => p.kind === "stale") ?? [];
  return (
    <header className={b.head}>
      <h1>Block {fmt(height)}</h1>
      <div className={b.meta}>
        {blk ? (
          <span title={blk.pool ? `Identified from its coinbase (${blk.identified_by === "address" ? "an output address" : "a tag"}): inferred.` : "The coinbase names no pool we know."}>
            Mined by <b>{blk.pool ?? "an unidentified pool"}</b>
          </span>
        ) : digest && <span>{digest.state === "mined" ? "No block stored at this height" : "Not mined yet"}</span>}
        {prov && <span title={prov.title}>built by <b>{prov.text}</b></span>}
        {blk?.transactions != null && <span><b>{fmt(blk.transactions)}</b> transactions</span>}
        {blk?.size != null && <span><b>{mb(blk.size)}</b></span>}
        {digest?.duration_ms != null && blk && (
          <span title="Between blocks reaching our node (one machine's clock)"><b>{shortSpan(digest.duration_ms)}</b> after {fmt(height - 1)}</span>
        )}
        <span>Epoch {fmt(ep.epoch)} · block <b>{fmt(ep.block)}</b> of 2,016</span>
        {stale.length > 0 && digest?.links.forks && (
          <span><Link href={digest.links.forks}>{plural(stale.length, "stale block")} at {fmt(height - 1)}</Link></span>
        )}
      </div>
    </header>
  );
}

/** One finding: a summary row, its details mounted once opened. */
function Finding({ label, meta, tone, children, defaultOpen = false }: {
  label: string; meta: React.ReactNode; tone?: "bad" | "warn"; children: () => React.ReactNode; defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <details open={open} onToggle={e => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary><span>{label}</span><span className={`${b.m} ${tone ? b[tone] : ""}`}>{meta}</span></summary>
      {open && <div className={b.open}>{children()}</div>}
    </details>
  );
}

function Findings({ height, digest, error, credit }: { height: number; digest: HeightDigest | null; error: string | null; credit: BlockCredit | undefined }) {
  const empty = useMemo(() => (digest ? emptyFirst(digest.feeds) : null), [digest]);
  if (!digest) {
    return (
      <section className={`${s.card} ${b.findings}`} aria-label="Findings">
        <div className={s.chead}><div className={s.title}><h2>Findings</h2></div></div>
        <p className={b.msg}>{error ?? "Loading…"}</p>
      </section>
    );
  }
  const n = Math.max(0, digest.baseline.to_height - digest.baseline.from_height + 1);
  const deps = digest.departures;
  const invalid = digest.block?.findings.find(f => f.key === "invalid_coinbase_no_merkle");
  const forked = digest.parents.length > 1 || !!digest.block?.findings.some(f => f.key === "prev_hash_fork");
  const cov = coverage(digest);
  const notCollected = credit?.state === "not_collected";
  return (
    <section className={`${s.card} ${b.findings}`} aria-label="Findings">
      <div className={s.chead}>
        <div className={s.title}><h2>Findings</h2></div>
        <span className={s.sub}>{deps.length || invalid || forked ? "" : "nothing unusual"}</span>
      </div>
      <div className={b.rows}>
        <Finding
          label="Unusual for this height"
          meta={digest.baseline.heights < 10 ? "too few heights to compare" : deps.length ? plural(deps.length, "value") : "none"}
          tone={deps.length ? "warn" : undefined}
          defaultOpen={deps.length > 0}
        >
          {() => (
            <>
              <p className={b.dim}>Compared with the {n} heights before; the thresholds are ours (modelled), the numbers observed.</p>
              {deps.length === 0 ? <p>Nothing lies outside what the heights before showed.</p> : (
                <ul>{deps.map((dp, i) => <li key={i}>{departure(dp, digest, "", n).replace(/`/g, "")}</li>)}</ul>
              )}
            </>
          )}
        </Finding>
        <Finding label="Invalid coinbase" meta={invalid ? plural(invalid.pools?.length ?? 0, "feed") : "none found"} tone={invalid ? "bad" : undefined}>
          {() => invalid ? (
            <>
              <p>Empty templates at this height whose coinbase paid more than the block subsidy (observed; checked against the stored templates when the block arrived).</p>
              <ul>{(invalid.pools ?? []).map(p => <li key={p.pool}>{p.pool} <span className={b.dim}>· {plural(p.templates, "template")}</span></li>)}</ul>
            </>
          ) : <p>No template at this height failed the check when the block arrived{digest.block ? "" : " (no block stored yet: not checked)"}.</p>}
        </Finding>
        <Finding label="Fork at this height" meta={forked ? plural(digest.parents.length, "parent") : `none · all feeds on ${fmt(height - 1)}`} tone={forked ? "warn" : undefined}>
          {() => (
            <>
              <ul>
                {digest.parents.map((p, i) => (
                  <li key={p.hash ?? i}>
                    {p.kind === "active" ? `the active chain's block ${fmt(height - 1)}` : p.kind === "stale" ? `a stale block${p.pool ? ` mined by ${p.pool}` : ""}` : "no block we know"}
                    <span className={b.dim}> · {plural(p.feeds, "feed")}, {plural(p.templates, "template")}{p.names.length && p.kind !== "active" ? `: ${p.names.join(", ")}` : ""}</span>
                  </li>
                ))}
              </ul>
              {forked && (
                <>
                  <HeightForkTimeline height={height} invalidCoinbasePools={invalid?.pools?.map(p => p.pool) ?? null} />
                  {digest.links.forks && <p><Link href={digest.links.forks}>This height on Forks →</Link></p>}
                </>
              )}
            </>
          )}
        </Finding>
        <Finding
          label="Empty templates first"
          meta={empty && empty.rows.length ? `${empty.rows.length} of ${empty.of} feeds · up to ${shortSpan(empty.maxMs)}` : "none"}
          defaultOpen={!!empty && empty.rows.length > 0}
        >
          {() => empty && <EmptyFirstBars data={empty} height={height} />}
        </Finding>
        <Finding label="Coverage" meta={`${plural(cov.feeds, "feed")}${notCollected ? " · pool not collected" : ""}`} tone={notCollected ? "warn" : undefined}>
          {() => (
            <ul>
              <li>{plural(cov.feeds, "feed")} sent templates for this height; {fmt(cov.reliable)} also at the height before, so their first template here is placed.</li>
              {notCollected && <li>The block&apos;s pool is one none of our feeds&apos; templates pay.</li>}
              {cov.absent.length > 0 && (
                <li>No template from {cov.absent.map(a => `${a.feed} (there at ${a.prev} of the ${n} heights before)`).join(", ")}. A gap in our collection looks the same as a feed that sent nothing.</li>
              )}
            </ul>
          )}
        </Finding>
      </div>
    </section>
  );
}

function Matched({ block, adjusted, credit, transactions }: { block: BlockMatches; adjusted: boolean; credit: BlockCredit | undefined; transactions: number | null }) {
  const rows = matchesByPool(block.matches, adjusted);
  const first = rows[0];
  const lead = block.seen_ms !== null && first ? block.seen_ms - first.t_ms : null;
  const best = rows.find(r => r.coinbase === "coinbase") ?? rows.find(r => r.coinbase === "layout");
  const prov = creditText(credit);
  return (
    <>
      <div className={s.stats} style={{ margin: "4px 18px 0" }}>
        <div className={s.stat} title={`When its transaction set first reached one of our collectors${adjusted ? " (latency adjusted)" : ""}, before the block reached our node. ${CLOCKS}`}>
          <div className={s.k}>First with its set</div>
          <div className={s.v}>{lead === null ? "–" : lead >= 0 ? <>−{shortSpan(lead)}</> : "after"}</div>
          <div className={s.s}>{lead === null ? "no arrival time" : "before the block reached us"}</div>
        </div>
        <div className={s.stat} title="Feeds whose stored templates carried exactly the block's transaction set (verified by its merkle path)">
          <div className={s.k}>Same set at</div>
          <div className={s.v}>{rows.length}<small>{rows.length === 1 ? "feed" : "feeds"}</small></div>
          <div className={s.s}>{prov ? <span title={prov.title}>provider {prov.text}</span> : "verified"}</div>
        </div>
        <div className={s.stat} title={best?.coinbase ? FIT_TITLE[best.coinbase] : "No feed's coinbase fits the block's: the set only"}>
          <div className={s.k}>Transactions</div>
          <div className={s.v}>{transactions !== null ? fmt(transactions) : "–"}</div>
          <div className={s.s}>{best ? `coinbase fits ${best.pool}` : "set only"}</div>
        </div>
      </div>
      <div className={s.wrap} style={{ marginTop: 14 }}>
        <table className={s.tbl}>
          <thead>
            <tr>
              <th>Feed</th>
              <th title="Our connections to the feed that received the set, the first to receive it first">Conns</th>
              <th className={s.right} title={`How long before the block reached our node it first received the set${adjusted ? " (latency adjusted)" : ""}. ${CLOCKS}`}>Before block</th>
              <th title="The best fit over its connections">Coinbase</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.pool} className={s.r} title={r.connections.map(m => `${m.connection}: ${new Date(Number(m.first_us) / 1000).toISOString().slice(11, 23)} UTC, ${plural(m.templates, "template")}${m.coinbase ? `, ${FIT_LABEL[m.coinbase]}` : ""}`).join("\n")}>
                <td>{r.pool}</td>
                <td className={s.mono}>{r.first.connection}{r.connections.length > 1 && <span className={s.dim}> {r.connections.slice(1).map(m => m.connection).join(" ")}</span>}</td>
                <td className={`${s.num} ${s.right}`}>{block.seen_ms === null ? "–" : block.seen_ms >= r.t_ms ? `−${shortSpan(block.seen_ms - r.t_ms)}` : "after"}</td>
                <td title={r.coinbase ? FIT_TITLE[r.coinbase] : "the block's coinbase bytes aren't stored"}>
                  {r.coinbase ? <>{FIT_LABEL[r.coinbase]}{r.mixed ? "*" : ""}</> : <span className={s.dim}>–</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className={s.note}>
        A matching set identifies the template&apos;s transactions, not who mined the block: unrelated feeds can carry the same set.
        {rows.some(r => r.mixed) && " * its connections fit differently (hover the row)."}
      </p>
    </>
  );
}

function Winner({ height, credit, transactions }: { height: number; credit: BlockCredit | undefined; transactions: number | null }) {
  const { blocks, error } = useBlockTemplateMatches(height);
  const [adjusted] = useLatencyAdjusted("timing-chart");
  const prov = creditText(credit);
  return (
    <section className={`${s.card} ${b.winner}`} aria-label="Template that became the block">
      <div className={s.chead}>
        <div className={s.title}><h2>Template that became the block</h2></div>
        {prov && <span className={s.sub} title={prov.title}>template provider: {prov.text}</span>}
      </div>
      {!blocks ? <p className={b.msg}>{error ?? "Loading…"}</p>
        : blocks.length === 0 ? <p className={b.msg}>No block stored at this height.</p>
        : blocks.map(blk => (
          <div key={blk.hash}>
            {blocks.length > 1 && <p className={b.msg} style={{ fontFamily: "var(--font-mono, monospace)", fontSize: 11 }}>{blk.hash}</p>}
            {blk.state === "verified" ? <Matched block={blk} adjusted={adjusted} credit={credit} transactions={transactions} />
              : blk.state === "unknown" ? <p className={b.msg}>Not checked yet: this block&apos;s merkle path isn&apos;t stored.</p>
              : blk.state === "empty_block" ? <p className={b.msg}>Empty block: any empty template has its transactions, so nothing is proven.</p>
              : (
                <p className={b.msg} title="the pool isn't one we collect, the job was never sent to our connections, or our collection had a gap">
                  No stored template has this block&apos;s transactions.
                  {blk.closest && <><br /><span className={b.dim}>Closest: the first {plural(blk.closest.transactions, "transaction")} agree, in templates from {blk.closest.pools.join(", ")}.</span></>}
                </p>
              )}
          </div>
        ))}
    </section>
  );
}

export default function BlockPage({ height }: { height: number }) {
  const router = useRouter();
  const { digest, error } = useHeightDigest(height);
  const heights = useMemo(() => [height], [height]);
  const { credits } = useBlockCredits(heights);
  const credit = credits.get(height);
  const timing = useMemo(() => (digest ? firstTemplates(digest.feeds) : null), [digest]);
  const [plots, setPlots] = useState(false);
  const blockSeenMs = digest?.block?.seen_via === "zmq" ? digest.block.seen_ms : null;

  return (
    <main className={`${s.page} font-ui text-sw-text`}>
      <div className={`${s.card} ${s.stripCard}`}>
        <BlocksStrip onBlockClick={h => router.push(h > 0 ? `/height/${h}` : "/")} selectedBlockHeight={height} />
      </div>
      <Heading height={height} digest={digest} credit={credit} />
      <div className={b.pair}>
        <Findings height={height} digest={digest} error={error} credit={credit} />
        <Winner height={height} credit={credit} transactions={digest?.block?.transactions ?? null} />
      </div>
      <section className={`${s.card} ${b.cardPad}`} aria-label="Time to first template">
        <div className={s.chead}>
          <div className={s.title}>
            <h2>Time to first template</h2>
            <span className={`${s.sub} ${b.wrapSub}`} title="Receive times, not latency adjusted, over every connection of each feed">after the earliest feed&apos;s, per feed</span>
          </div>
          <FirstTemplateLegend />
        </div>
        {timing ? <FirstTemplateChart data={timing} height={height} /> : <p className={b.msg}>{error ?? "Loading…"}</p>}
      </section>
      <BlockTemplates height={height} blockSeenMs={blockSeenMs} />
      <section className={`${s.card} ${b.cardPad}`}>
        <details className={b.plots} open={plots} onToggle={e => setPlots((e.currentTarget as HTMLDetailsElement).open)}>
          <summary><h2>Timing plots</h2> <span className={s.sub}>{plots ? "" : "every template over time, per pool"}</span></summary>
          {plots && <div className={b.plotBox}><TimingPlots blockHeight={height} /></div>}
        </details>
      </section>
    </main>
  );
}
