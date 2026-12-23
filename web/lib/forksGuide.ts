/**
 * The text of /llms/forks: the Forks view (lib/forksSummary.ts, /api/forks) as Markdown an AI agent can quote: invalid
 * work first (every episode of it, newest first, each told in a sentence with its numbers), then the recent forks as a
 * table, then counts by kind. For a client that can't fetch JSON or whose tool summarises it (as /llms/providers is
 * for template providers): numbers in text survive a summary as written, so an agent can quote them and draw from
 * them. Each episode links its page and its card image on the site, which a reader can open, not an API route.
 *
 * Pure: the route (app/llms/forks/route.ts) supplies the origin and the all-history summary. Nothing here is computed
 * apart from the summary's facts. The wording is the glossary's: a feed is our label for a pool endpoint; no cause,
 * no intent and no operator is stated.
 */
import { DOCS_RAW_URL } from "./agentGuide";
import { answerHeader } from "./llmsAnswer";
import { isInvalid } from "./forkRaces";
import { pagePath, type ShareKind } from "./forksPath";
import type { Episode } from "./unknownParents";

/** Recent forks listed (newest first), the feeds named per invalid episode, and the window of "recent". */
export const RECENT_MAX = 25;
export const FEEDS_MAX = 12;
export const RECENT_EPOCHS = 6;
const EPOCH_BLOCKS = 2016;
const MAX_MONEY_SATS = 21_000_000 * 1e8;

export interface ForksGuideOptions {
  /** The site's origin, e.g. "https://stratum.work". */
  origin: string;
  /** The all-history summary's episodes (any order), its tip, start and time. */
  episodes: readonly Episode[];
  tipHeight: number | null;
  fromHeight: number | null;
  generatedAt: number | null;
}

const num = (n: number) => n.toLocaleString("en-US");
const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const utcSec = (ms: number | null) => (ms === null ? "an unknown time (VPN connections only)" : `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`);
/** An episode's date: of its first template, or (no time: VPN connections only) of its extent; a date, not a time. */
const day = (e: Pick<Episode, "first_ms" | "from_ms">) => new Date(e.first_ms ?? e.from_ms).toISOString().slice(0, 10);
const cell = (s: string) => s.replace(/\s+/g, " ").replace(/\|/g, "/").trim();
const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
/** Satoshis as BTC, with as many places as needed (at most 8). */
export const btc = (sats: number) => `${(sats / 1e8).toFixed(8).replace(/0+$/, "").replace(/\.$/, "")} BTC`;
/** "15 min 38 s", "1 min 17 s", "42 s", "2 h 05 min". */
export function lasted(ms: number | null): string {
  if (ms === null) return "– (VPN connections only: no time)";
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
  return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")} min`;
}

/** What an episode's templates were built on, in plain words. */
export const KIND_WORDS: Record<ShareKind, string> = {
  stale: "a block that lost a race: a stale block we recorded",
  bitcoin_block: "a block with Bitcoin's proof of work that our node never recorded",
  never_appeared: "a block header with Bitcoin's proof of work that no pool's node went on to accept",
  other_chain: "another chain's block (work for another coin on the same endpoint)",
  invalid_parent: "a parent that is not a valid Bitcoin block (its hash misses Bitcoin's difficulty target)",
  invalid_coinbase: "our best block (no fork): the templates themselves were invalid",
  undetermined: "a parent whose kind can't be determined from what we store",
};

/** The same, short, for a sentence or a table cell. */
export const KIND_SHORT: Record<ShareKind, string> = {
  stale: "a stale block (a block that lost a race)",
  bitcoin_block: "a block our node never recorded",
  never_appeared: "a block header no pool's node accepted",
  other_chain: "another chain's block",
  invalid_parent: "a parent that is not a valid block",
  invalid_coinbase: "our best block",
  undetermined: "a parent of undetermined kind",
};
const builtOn = (e: Episode) => e.kind === "stale" && e.facts.stale_block?.miner
  ? `a stale block mined by ${cell(e.facts.stale_block.miner)} (a block that lost a race)` : KIND_SHORT[e.kind];

const feedList = (e: Episode, counts = false) => {
  const names = e.pools.map(p => counts ? `${cell(p.pool)} ${num(p.templates)}` : cell(p.pool));
  return names.length <= FEEDS_MAX ? names.join(", ") : `${names.slice(0, FEEDS_MAX).join(", ")} and ${names.length - FEEDS_MAX} more`;
};

function invalidSection(e: Episode, all: readonly Episode[], origin: string, n: number): string {
  const page = `${origin}${pagePath(e, all, "all")}`;
  const when = utcSec(e.first_ms);
  const out: string[] = [];
  const ic = e.invalid_coinbase;
  if (e.kind === "invalid_parent") {
    out.push(`### ${n}. Height ${num(e.height)}, ${day(e)}: templates on a parent that is not a valid block`, "");
    out.push(`From ${when}, ${plural(e.pools.length, "feed")} sent ${plural(e.templates, "template")} for height ${num(e.height)} on a parent whose hash misses Bitcoin's difficulty target, so it is not a valid block, and no block built on it could be valid. The last arrived ${lasted(e.duration_ms)} after the first. Our best block was at ${e.facts.tip_at_first === null ? "an unknown height" : num(e.facts.tip_at_first)} when it began${e.facts.tip_at_last !== null && e.facts.tip_at_last !== e.facts.tip_at_first ? ` and at ${num(e.facts.tip_at_last)} when it ended` : ""}. Parent: \`${e.parent}\`.`, "");
  } else {
    const feeds = ic ? ic.pools : [];
    const subsidy = feeds.find(p => p.subsidy_sats !== null)?.subsidy_sats ?? null;
    const tpl = feeds.reduce((s, p) => s + p.templates, 0);
    const isBounds = (p: (typeof feeds)[number]) => p.reason === "out_of_bounds" || p.total_sats < 0 || p.total_sats > MAX_MONEY_SATS
      || (p.subsidy_sats !== null && p.total_sats <= p.subsidy_sats);
    const allOverSubsidy = feeds.length > 0 && feeds.every(p => p.subsidy_sats !== null && !isBounds(p));
    out.push(`### ${n}. Height ${num(e.height)}, ${day(e)}: ${allOverSubsidy ? "templates with an invalid coinbase (over the block reward)" : "templates with an invalid coinbase"}`, "");
    if (allOverSubsidy) {
      out.push(`At height ${num(e.height)}, ${plural(feeds.length, "feed")} sent ${plural(tpl, "template")} whose coinbase paid out more than the ${subsidy === null ? "block reward" : btc(subsidy)} block reward with no transactions to pay fees from, so a block built from one would have been rejected by every node.`);
    } else {
      out.push(`At height ${num(e.height)}, ${plural(feeds.length, "feed")} sent ${plural(tpl, "template")} with an invalid coinbase (an empty template paying more than the ${subsidy === null ? "block reward" : btc(subsidy)} block reward, or coinbase outputs below 0 or above 21 million BTC or totalling above 21 million BTC), so a block built from one would have been rejected by every node.`);
    }
    if (e.kind !== "invalid_coinbase") {
      out.push(`The same height also had a fork: ${plural(e.pools.length, "feed")} built on ${builtOn(e)} for ${lasted(e.duration_ms)}, from ${when}.`);
    }
    out.push("");
    if (feeds.length) {
      out.push("| Feed | Templates | Largest payout | Over the reward by |", "|---|---|---|---|");
      for (const p of feeds) {
        const over = p.total_sats > MAX_MONEY_SATS ? "exceeds 21M BTC"
          : isBounds(p) ? "out-of-bounds output"
          : p.subsidy_sats === null ? "not known"
          : btc(p.total_sats - p.subsidy_sats);
        out.push(`| ${cell(p.pool)} | ${num(p.templates)} | ${btc(p.total_sats)} | ${over} |`);
      }
      out.push("");
    }
  }
  if (e.kind !== "invalid_coinbase") {
    out.push(e.kind === "invalid_parent"
      ? `Templates per feed (${plural(e.pools.length, "feed")}, the first to arrive first): ${feedList(e, true)}.`
      : `Feeds in the fork (${e.pools.length}, the first to arrive first): ${feedList(e)}.`, "");
  }
  out.push(`Page: ${page} · Picture (PNG): ${page}/opengraph-image · Feed by feed (who switched when, who went back, who stayed): ${origin}/llms${pagePath(e, all, "all")}`, "");
  return out.join("\n");
}

/** The text of /llms/forks. */
export function forksGuide({ origin, episodes, tipHeight, fromHeight, generatedAt }: ForksGuideOptions): string {
  const base = origin.replace(/\/+$/, "");
  const all = [...episodes].sort((a, b) => (b.first_ms ?? b.from_ms) - (a.first_ms ?? a.from_ms) || b.height - a.height);
  const invalid = all.filter(isInvalid);
  const recentFrom = tipHeight === null ? null : tipHeight - RECENT_EPOCHS * EPOCH_BLOCKS;
  // in Bitcoin time: our tip when it began (another chain's template heights aren't Bitcoin's)
  const inRecent = (e: Episode) => recentFrom === null || (e.facts.tip_at_first ?? e.height - 1) + 1 > recentFrom;
  const forks = all.filter(e => !isInvalid(e) && e.kind !== "other_chain" && inRecent(e));
  const out: string[] = [];

  out.push("# Forks and invalid work: templates built on something other than the chain's best block", "");
  out.push(answerHeader(base, "for example every episode of invalid work on a block-height axis, from the Chart data table at the end", `Go deeper: each episode's story, feed by feed, is at ${base}/llms/forks/<height>.`), "");
  out.push("> stratum.work records the block templates Bitcoin mining pools send their miners. Almost always every pool builds on the same block, the active chain's newest. This page lists the exceptions: work that could never have become a valid block, and forks, where pools built on another block for a while. Plain text for AI agents: every number can be quoted as written.", "");
  out.push(generatedAt !== null && tipHeight !== null
    ? `Computed ${utc(generatedAt)} (\`generated_at\` ${generatedAt}) at tip height ${num(tipHeight)} (\`tip_height\` ${tipHeight}), over all history${fromHeight !== null ? ` from height ${num(fromHeight)}` : ""}. Cite the pages linked below; this page is ${base}/llms/forks.`
    : `No tip is stored yet. Cite the pages linked below; this page is ${base}/llms/forks.`, "");

  out.push("## Read this first", "");
  out.push(`- **Words.** A **feed** is the templates we collect from one pool endpoint, under our own label (often the pool's name, not a claim that the pool built them). An **episode** is the templates built on one parent other than our best block. **Invalid work** is work that could never make a valid block, whoever found the proof of work: templates on a parent that is not a valid block, or templates with an invalid coinbase (empty templates paying more than the block reward, or coinbase outputs below 0 or above 21 million BTC or totalling above 21 million BTC).`);
  out.push("- **What this page does not show:** why a pool sent the work, whether a miner found a block on it (a block on invalid work would be rejected, so it never reaches the chain), or anything about endpoints we don't collect.");
  out.push(`- **How to cite.** Link each episode's page (${base}/forks/<height>): it draws the episode on a block-height axis. Its picture, ${base}/forks/<height>/opengraph-image, is a 1,200 × 630 PNG of the episode; if your client can't show an image from its URL, link it as a figure. ${base}/forks lists every episode; its "Invalid" filter shows the invalid work.`);
  out.push(`- **Go deeper.** ${base}/llms/forks/<height> tells one episode feed by feed: what each feed was building on before, when it switched, how many templates it sent (empty or not, and which overpaid), when it left, and whether it went back to its previous work or on to the next block, with the blocks around it. That is where the story is.`);
  out.push(`- **Kinds of statement.** The templates, their times and what they paid are recorded as received. Whether a parent is a valid block is checked against Bitcoin's difficulty target. The kind of a parent we never received as a block is inferred by stated rules (methodology, "Forks": ${DOCS_RAW_URL}/methodology.md).`, "");

  out.push(`## Invalid work: ${plural(invalid.length, "episode")}${invalid.length ? `, heights ${num(Math.min(...invalid.map(e => e.height)))} to ${num(Math.max(...invalid.map(e => e.height)))}` : ""}`, "");
  if (invalid.length === 0) out.push("None recorded.", "");
  invalid.forEach((e, i) => out.push(invalidSection(e, all, base, i + 1)));

  out.push(`## Recent forks: the last ${RECENT_EPOCHS} difficulty epochs${recentFrom !== null ? ` (heights above ${num(recentFrom)})` : ""}`, "");
  out.push("Pools building on another block for a while, newest first; invalid work is above, and work for other chains is only counted below. A race (a stale block) is the usual case: two blocks found close together, and pools split between them until one wins.", "");
  if (forks.length === 0) out.push("None in this window.", "");
  else {
    out.push("| Height | Date | Built on | Feeds | Templates | Lasted | Page |", "|---|---|---|---|---|---|---|");
    for (const e of forks.slice(0, RECENT_MAX)) {
      const on = e.kind === "stale" && e.facts.stale_block?.miner ? `a stale block mined by ${cell(e.facts.stale_block.miner)}` : KIND_SHORT[e.kind];
      out.push(`| ${num(e.height)} | ${day(e)} | ${on} | ${e.pools.length} | ${num(e.templates)} | ${lasted(e.duration_ms)} | ${base}${pagePath(e, all, "all")} |`);
    }
    if (forks.length > RECENT_MAX) out.push("", `And ${forks.length - RECENT_MAX} older in the window: ${base}/forks lists them all.`);
    out.push("");
  }

  out.push("## How many, by kind", "");
  const kinds: ShareKind[] = ["invalid_parent", "invalid_coinbase", "stale", "bitcoin_block", "never_appeared", "other_chain", "undetermined"];
  out.push(`| Built on | Last ${RECENT_EPOCHS} epochs | All history |`, "|---|---|---|");
  for (const k of kinds) {
    const of = all.filter(e => e.kind === k);
    if (of.length === 0) continue;
    out.push(`| ${KIND_WORDS[k]} | ${num(of.filter(inRecent).length)} | ${num(of.length)} |`);
  }
  const withFinding = all.filter(e => e.kind !== "invalid_coinbase" && e.invalid_coinbase !== null).length;
  if (withFinding) out.push("", `${plural(withFinding, "fork episode")} above also had templates with an invalid coinbase at the same height (listed under invalid work).`);
  out.push("");

  // one row per invalid episode, for an agent to chart as written (oldest first: a block-height axis reads left to right)
  out.push("## Chart data: invalid work", "");
  out.push("One row per episode of invalid work, oldest first, for a chart on a block-height axis. \"Over the reward\" is the largest excess above the block subsidy for an overpaying coinbase at that height (blank for a parent that is not a valid block or a non-overpaying output-bounds finding).", "");
  out.push("| Height | Date | Kind | Feeds | Templates | Seconds | Over the reward (BTC) | Page |", "|---|---|---|---|---|---|---|---|");
  for (const e of [...invalid].sort((a, b) => a.height - b.height)) {
    const ic = e.invalid_coinbase?.pools ?? [];
    const parent = e.kind === "invalid_parent";
    const over = ic.filter(p => p.reason !== "out_of_bounds" && p.subsidy_sats !== null && p.total_sats > p.subsidy_sats && p.total_sats <= MAX_MONEY_SATS)
      .map(p => p.total_sats - p.subsidy_sats!);
    const feeds = parent ? e.pools.length : ic.length;
    const templates = parent ? e.templates : ic.reduce((t, p) => t + p.templates, 0);
    const secs = parent && e.duration_ms !== null ? Math.round(e.duration_ms / 1000) : "";
    const btcOver = over.length ? (Math.max(...over) / 1e8).toFixed(8) : "";
    out.push(`| ${e.height} | ${day(e)} | ${parent ? "invalid parent" : "invalid coinbase"} | ${feeds} | ${templates} | ${secs} | ${btcOver} | ${base}${pagePath(e, all, "all")} |`);
  }
  out.push("");

  out.push("## The data behind this page", "");
  out.push(`For a client that can read JSON as written: ${base}/api/forks?view=strip (every episode in a few KB), ${base}/api/forks?parent=<parent hash> (one episode with its templates), ${base}/api/forks?range=all (the full summary). The guide: ${base}/llms.txt.`, "");
  return out.join("\n");
}
