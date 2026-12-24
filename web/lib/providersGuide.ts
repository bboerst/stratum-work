/**
 * The text of /llms/providers: which feeds share a template provider, and on what evidence, for the last full
 * difficulty epoch and the current one, as Markdown an AI agent can quote. It is the evidence route's data
 * (lib/providersEvidence.ts, /api/template-providers/evidence) in sentences and tables, for a client that can't fetch
 * JSON or whose tool summarises it; nothing here is computed apart from that data, except whether a feed's label is
 * its pool's name (sameName, below).
 *
 * Pure: the route (app/llms/providers/route.ts) supplies the origin and the evidence. The wording is the glossary's
 * (docs/glossary.md): "one template provider serves these feeds", and no word that claims a direction, an agreement
 * or who runs what. The test checks that, and the size (under about 15 KB).
 */
import { DOCS_RAW_URL } from "./agentGuide";
import { answerHeader } from "./llmsAnswer";
import type { EvidenceNode, EvidencePair, EvidenceThreshold, ProvidersEvidence } from "./providersEvidence";

/** The partial overlaps shown per epoch (the strongest), and the pairs shown per provider (the weakest). */
export const PARTIAL_MAX = 8;
export const PAIRS_PER_ROW = 3;
/** The feeds paying another pool shown per epoch (the most sets first), and the other feeds named for each. */
export const PROXIES_MAX = 10;
const ALSO_MAX = 3;

export interface ProvidersGuideOptions {
  /** The site's origin, e.g. "https://stratum.work" (no trailing slash needed). */
  origin: string;
  /** The last full epoch's evidence; null while it has no counted heights. */
  last: ProvidersEvidence | null;
  /** The current epoch's; null in its first two hours (nothing counted yet). */
  current: ProvidersEvidence | null;
  /** The epoch our tip is in; null without a tip. */
  currentEpoch: number | null;
}

const num = (n: number) => n.toLocaleString("en-US");
/** A share (a multiple of 0.0001) as a percentage: one place, rounded down; two places (exact) below 10%. */
const pct = (share: number) => {
  const k = Math.round(share * 10_000);
  return k < 1000 ? `${(k / 100).toFixed(2)}%` : `${(Math.floor(k / 10) / 10).toFixed(1)}%`;
};
const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** A name inside a table cell or a sentence: one line, no cell separator. */
const text = (s: string) => s.replace(/\s+/g, " ").replace(/\|/g, "/").trim();

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
/**
 * Whether a feed's label is the pool's name: the same apart from case, spaces and punctuation ("PoolA", "Pool A"), or
 * one begins with the other ("PoolA" for "PoolA Global") while no other feed has the pool's exact name. A feed's
 * label is ours, so this compares names only; the page says so.
 */
export function sameName(feed: string, pool: string, feeds: readonly string[]): boolean {
  const f = norm(feed), p = norm(pool);
  if (f === p) return true;
  if (!f || !p || !(f.startsWith(p) || p.startsWith(f))) return false;
  return !feeds.some(o => o !== feed && norm(o) === p);
}

const fmtRange = (t: EvidenceThreshold): string => {
  if (t.k === null) return "–";
  const lo = t.lo ?? t.k, hi = t.hi ?? t.k;
  return lo === hi ? String(t.k) : `${lo}–${hi}`;
};
const fmtSharePct = (n: number, tot: number): string => {
  if (tot <= 0 || n <= 0) return "0%";
  const p = (n / tot) * 100;
  return p < 0.05 ? "<0.1%" : `${p >= 99.95 ? "100" : p.toFixed(1)}%`;
};
const fmtThresholdBrief = (t: EvidenceThreshold, tot: number, showMargin: boolean): string => {
  if (t.k === null) return "–";
  const range = fmtRange(t);
  if (!showMargin || t.k <= 1 || tot <= 0) return range;
  const share = ((t.top_minus_one / tot) * 100).toFixed(1);
  const gap = t.margin_pct !== null && t.margin_pct >= 0.05
    ? `−${t.margin_pct.toFixed(1)}%`
    : `${t.margin_blocks} blk`;
  return `${range} (top ${t.k - 1}: ${share}%, ${gap})`;
};

function epochSection(e: ProvidersEvidence, role: "last" | "current"): string {
  const { nodes, providers, sets_min } = e;
  const bar = `${Math.round(e.share_min * 100)}%`;
  const feeds = [...new Set(nodes.map(n => n.feed))];
  const out: string[] = [];

  out.push(`## Epoch ${e.epoch}: heights ${num(e.first_height)} to ${num(e.last_height)} (${role === "last" ? "the last full epoch" : "the current epoch"}${e.complete ? "" : ", provisional"})`, "");
  const dates = e.first_block_ms !== null && e.last_block_ms !== null
    ? ` Its blocks are dated ${day(e.first_block_ms)} to ${day(e.last_block_ms)} (header times).` : "";
  out.push(e.complete
    ? `Final: all ${num(e.heights_counted)} heights are counted and all ${num(e.blocks)} blocks are in.${dates}`
    : `Provisional: ${num(e.heights_counted)} of 2,016 heights are counted and ${num(e.blocks)} of its blocks are in so far. A height is counted two hours after its block, so the rows below can still change.${dates}`, "");

  if (e.coalition && e.blocks > 0) {
    const c = e.coalition;
    const part = c.partial_pairs > 0 ? `, ${c.partial_pairs} partial-sharing` : "";
    out.push(
      `Coalition (modelled): >1/2 ${fmtThresholdBrief(c.k50, e.blocks, true)}, >1/3 ${fmtThresholdBrief(c.k33, e.blocks, false)}; proven ${fmtSharePct(c.proven, e.blocks)}, unplaced ${fmtSharePct(c.unplaced, e.blocks)}${part}.`,
      "",
    );
  }

  // providers that serve a feed or have blocks; the rest are single nodes (a feed's smaller node, or under sets_min)
  const shown = providers.map((p, i) => ({ p, i })).filter(x => x.p.feeds.length > 0 || x.p.blocks > 0)
    // each listed feed's largest node in the provider (nodes are in order of sets), and the provider's other nodes
    .map(x => {
      const main = x.p.feeds.map(f => x.p.nodes.find(k => nodes[k].feed === f)!);
      return { ...x, main, rest: x.p.nodes.filter(k => !main.includes(k)) };
    });
  const rowOf = new Map(shown.map((x, row) => [x.i, row + 1]));
  const where = (n: EvidenceNode) => (rowOf.has(n.provider) ? `#${rowOf.get(n.provider)}` : "no row");
  const pays = (n: EvidenceNode) => (n.pool === null ? "unidentified" : text(n.pool));
  const node = (n: EvidenceNode) => `${text(n.feed)} (${n.pool === null ? "unidentified payer" : `pays ${text(n.pool)}`})`;

  out.push("### Template providers", "");
  out.push(`Each row is one template provider: **one template provider serves the feeds in a row** (modelled, from observed sets). Blocks follow the exact transaction-set match, or the pool's largest node when unmatched.`, "");
  out.push("| # | Feeds it serves | Pool its templates pay | Blocks counted for it |", "|---|---|---|---|");
  for (const { p, i, main, rest } of shown) {
    const one = new Set(p.nodes.map(k => nodes[k].pool)).size === 1;
    const smaller = (k: number) => `a smaller node of the ${text(nodes[k].feed)} feed (${num(nodes[k].sets)} sets)`;
    const paid = one
      ? [pays(nodes[p.nodes[0]]), ...(main.length ? rest.map(k => `also ${smaller(k)}`) : [])]
      : [...main.map(k => `${text(nodes[k].feed)}: ${pays(nodes[k])}`), ...rest.map(k => `${smaller(k)}: ${pays(nodes[k])}`)];
    const blocks = p.blocks === 0 || (p.block_pools.length === 1 && one) ? num(p.blocks)
      : `${num(p.blocks)} (${p.block_pools.map(b => `${text(b.pool)} ${num(b.blocks)}`).join(", ")})`;
    out.push(`| ${rowOf.get(i)} | ${p.feeds.length ? p.feeds.map(text).join(", ") : `none (${rest.map(smaller).join(", ")})`} | ${paid.join("; ")} | ${blocks} |`);
  }
  out.push("");
  const o = e.other_blocks;
  const sev = o.several_providers ? `, ${num(o.several_providers)} matching several providers` : "";
  out.push(`Blocks counted for no row: ${num(o.miner_built)} with miner-built templates, ${num(o.not_on_our_feeds)} by pools not on our feeds, ${num(o.unidentified)} unidentified${sev}. With the rows above that is all ${num(e.blocks)} blocks.`);
  const alone = providers.length - shown.length;
  if (alone > 0) {
    out.push(`${num(alone)} more ${alone === 1 ? "node stands" : "nodes stand"} alone, with no blocks and no feed listed (a feed's smaller node, or under ${sets_min} sets): see the JSON.`);
  }
  out.push("");

  // the direct evidence between the feeds of each provider that serves several
  const shared = new Map(e.pairs.map(p => [`${p[0]},${p[1]}`, p]));
  const several = shown.filter(x => x.main.length > 1);
  if (several.length > 0) {
    out.push("### The evidence between the feeds of one row", "");
    out.push(`Observed counts between the feeds' largest nodes, the weakest pairs first.`, "");
    out.push("| # | Feed | Feed | Both received | The smaller node's sets | Share |", "|---|---|---|---|---|---|");
    for (const { i, main } of several) {
      const within: EvidencePair[] = [];
      for (let x = 0; x < main.length; x++) {
        for (let y = x + 1; y < main.length; y++) {
          const [a, b] = main[x] < main[y] ? [main[x], main[y]] : [main[y], main[x]];
          within.push(shared.get(`${a},${b}`) ?? [a, b, 0, 0]);
        }
      }
      within.sort((a, b) => a[3] - b[3] || a[2] - b[2]);
      for (const [a, b, n, share] of within.slice(0, PAIRS_PER_ROW)) {
        const through = share < e.share_min ? ` (below ${bar}: one provider through the row's other nodes)` : "";
        out.push(`| ${rowOf.get(i)} | ${node(nodes[a])} | ${node(nodes[b])} | ${num(n)} | ${num(Math.min(nodes[a].sets, nodes[b].sets))} | ${pct(share)}${through} |`);
      }
      const more = within.length - PAIRS_PER_ROW;
      if (more > 0) out.push(`| ${rowOf.get(i)} | ${num(more)} more ${more === 1 ? "pair" : "pairs"} | | | | at least ${pct(within[PAIRS_PER_ROW][3])} each |`);
    }
    out.push("");
  }

  // feeds whose templates pay a pool that isn't the feed's own name
  const big = nodes.filter(n => n.pool !== null && n.sets >= sets_min);
  const other = big.filter(n => !sameName(n.feed, n.pool!, feeds));
  const payersOf = (pool: string, but: string) => [...new Set(big.filter(n => n.pool === pool && n.feed !== but).map(n => n.feed))].sort();
  // the alias line looks at each feed's largest node only, on both sides (#417): a feed whose smaller node pays another
  // pool carries templates for two pools, which is not a feed labelled differently from the pool it pays; and another
  // feed's smaller node paying the pool doesn't make that pool "paid by another feed"
  const largest = new Map<string, EvidenceNode>();
  for (const n of nodes) if (!largest.has(n.feed) || n.sets > largest.get(n.feed)!.sets) largest.set(n.feed, n);
  const isLargest = (n: EvidenceNode) => largest.get(n.feed) === n;
  const mainPayersOf = (pool: string, but: string) => big.some(n => isLargest(n) && n.pool === pool && n.feed !== but);
  const renamed = other.filter(n => isLargest(n) && !mainPayersOf(n.pool!, n.feed));
  const proxies = other.filter(n => !renamed.includes(n) && payersOf(n.pool!, n.feed).length > 0);
  out.push("### Feeds whose templates pay another pool", "");
  if (proxies.length === 0) {
    out.push(`None in this epoch (observed): no feed with at least ${sets_min} sets pays a pool that another feed pays too and that isn't the feed's own name.`);
  } else {
    out.push(`Observed, from each template's coinbase. Each line is a feed whose templates pay a pool other than the feed's own:`, "");
    out.push("| Feed | Its templates pay | Sets | Templates | In row | Also paid by the feeds |", "|---|---|---|---|---|---|");
    for (const n of proxies.slice(0, PROXIES_MAX)) {
      const also = payersOf(n.pool!, n.feed);
      const named = also.slice(0, ALSO_MAX).map(text).join(", ") + (also.length > ALSO_MAX ? ` and ${also.length - ALSO_MAX} more` : "");
      out.push(`| ${text(n.feed)} | ${text(n.pool!)} | ${num(n.sets)} | ${num(n.templates)} | ${where(n)} | ${named} |`);
    }
    if (proxies.length > PROXIES_MAX) out.push("", `${num(proxies.length - PROXIES_MAX)} more with fewer sets: see the JSON.`);
  }
  if (renamed.length > 0) {
    out.push("", `Not listed, because no other feed pays the same pool, so it may be one pool under two names (a feed's label is ours): ${renamed.map(n => `${text(n.feed)} pays ${text(n.pool!)}`).join("; ")}.`);
  }
  out.push("");

  // partial overlap: nodes of different feeds under different providers. Shown: those with at least sets_min sets in
  // common, so that one set of a node with six isn't the strongest overlap of the epoch
  const apart = e.pairs.filter(([a, b]) => nodes[a].provider !== nodes[b].provider && nodes[a].feed !== nodes[b].feed);
  const partial = apart.filter(p => p[2] >= sets_min);
  out.push("### Partial overlap between feeds under different providers", "");
  if (partial.length === 0) {
    out.push(`None (observed): no two nodes of different feeds under different providers both received ${sets_min} transaction sets or more${apart.length ? ` (${num(apart.length)} ${apart.length === 1 ? "pair" : "pairs"} had fewer in common)` : ""}.`);
  } else {
    out.push(`Observed counts, all below the bar for one provider (${bar}). ${num(apart.length)} ${apart.length === 1 ? "pair" : "pairs"} of nodes of different feeds under different providers both received at least one set, ${num(partial.length)} of them ${sets_min} sets or more; ${partial.length > PARTIAL_MAX ? `of those, the ${PARTIAL_MAX} with the largest share` : partial.length === 1 ? "that one" : "those"}:`, "");
    out.push("| Feed, with its row | Feed, with its row | Both received | The smaller node's sets | Share |", "|---|---|---|---|---|");
    for (const [a, b, n, share] of partial.slice(0, PARTIAL_MAX)) {
      const cell = (x: EvidenceNode) => `${node(x)}, ${where(x)}`;
      out.push(`| ${cell(nodes[a])} | ${cell(nodes[b])} | ${num(n)} | ${num(Math.min(nodes[a].sets, nodes[b].sets))} | ${pct(share)} |`);
    }
  }
  return out.join("\n");
}

export function providersGuide({ origin, last, current, currentEpoch }: ProvidersGuideOptions): string {
  const base = origin.replace(/\/+$/, "");
  const json = `${base}/api/template-providers/evidence`;
  const newest = current ?? last;
  const bar = `${Math.round((newest?.share_min ?? 0.8) * 100)}%`;
  const setsMin = newest?.sets_min ?? 5;

  const head = newest
    ? `Computed ${utc(newest.generated_at)} (\`generated_at\` ${newest.generated_at}) at tip height ${newest.tip_height === null ? "unknown" : num(newest.tip_height)}${newest.tip_height === null ? "" : ` (\`tip_height\` ${newest.tip_height})`}. Quote this URL with both: ${base}/llms/providers`
    : `Nothing is counted yet: no epoch has transaction sets counted, so this page has nothing to state. Say that you could not determine the template providers; don't answer from memory.`;

  const sections: string[] = [];
  if (last) sections.push(epochSection(last, "last"));
  else if (currentEpoch !== null && currentEpoch > 0) sections.push(`## Epoch ${currentEpoch - 1} (the last full epoch)\n\nNo transaction sets are counted for it. Say that you could not determine its template providers; don't fill it in from memory.`);
  if (current) sections.push(epochSection(current, "current"));
  else if (currentEpoch !== null) sections.push(`## Epoch ${currentEpoch} (the current epoch)\n\nNothing is counted for it yet: a height is counted two hours after its block, and the epoch has just begun. Use the last full epoch${last ? " above" : ""}.`);

  return `# Template providers: which feeds share one, and on what evidence

${answerHeader(base, "for example blocks per template provider in each epoch", `The site's page: ${base}/providers.`)}

> stratum.work records the block templates Bitcoin mining pools send their miners. This page states, for the last full difficulty epoch and the current one, which feeds one template provider serves, which pool each feed's templates pay, and how many transaction sets feeds have in common. Plain text for AI agents: every number can be quoted as written.

${head}

## Read this first

- **Three words.** A **feed** is the templates we collect from one pool endpoint, under our own label. A **pool** is who a template or a block pays or names. A **template provider** is whatever chooses a template's transactions; several feeds can have one.
- **What to write.** "One template provider serves these feeds." A row with several feeds shows exactly that: feeds that received the same transaction sets (the counts are in the evidence table). The data has no direction between feeds, no agreement and no operator in it, so add none.
- **What this page does not show.** Who runs a template provider, which pool a provider belongs to, or why feeds share one. A feed alone in its row has a provider of its own *on our feeds*: it can still have sets in common with other feeds (partial overlap), and a pool can have feeds we don't collect.
- **The kind of each statement.** *Observed*: the counts (sets, templates, blocks, the sets two nodes both received) and the pool a template or block pays or names, read from its coinbase against the public pool list. *Modelled*: the template providers (a rule applied to those counts; the rule is a choice) and which provider a pool's blocks are counted for. *Verified*: nothing here; ${base}/api/block-template-matches?height=<height> has verified matches between a mined block and stored templates.
- **Terms.** A *node* is a feed together with the pool its templates pay; a feed can have several. *Sets* are distinct non-empty transaction sets, counted per height. *Both received* is the number of sets two nodes both received; a *share* is that over the smaller node's sets. A difficulty *epoch* is 2,016 blocks; epoch N starts at height N × 2,016. Say which epoch a statement is from; the current one is provisional.
- **A feed whose templates pay another pool** is what the glossary calls a **proxy pool** (also *front*): its templates pay or name a different pool than the feed's own. That says who is paid, not why (a business arrangement, white-labelling or a rental is not distinguished) and not who chose the transactions.

${sections.join("\n\n")}

## The rules behind this page

- Two nodes share a template provider when the sets both received are at least ${bar} of the smaller node's sets and each has at least ${setsMin}. The providers are the connected groups of such pairs, so two feeds in one row need not have sets in common directly: the evidence table has each row's weakest pairs.
- A feed is listed under the provider of its node with the most sets. Its smaller nodes can sit elsewhere.
- A block counts for the provider whose nodes (≥ ${setsMin} sets) carried its exact transaction set (among several, the one paying its pool with the most sets; none paying it → no row), else its pool's largest node. Its coinbase pool never changes.
- A feed is listed as paying another pool when the pool's name is not the feed's label (compared without case, spaces and punctuation; one may begin with the other) and another feed's templates pay that pool too. "May be one pool under two names" is said only of a feed's node with the most sets, and only when no other feed's node with the most sets pays that pool. A feed's label is ours.
- Partial overlap has no cause in the data. Report it as observed, with its counts.
- Empty templates are never counted, and timing is not part of the rule.
- Feeds excluded from the live site are included: these are counts of finished heights (history), as in the site's "Who builds the templates" chart. Their live templates are not shown on this site.
- No payout address or script is given: a node is named by its feed and its pool only.

The same facts as JSON, with every pair of nodes: ${json}?epoch=last (or \`epoch=current\`, or an epoch's number${last ? `: \`epoch=${last.epoch}\`` : ""})
Methodology, "Template providers": ${DOCS_RAW_URL}/methodology.md
Glossary: ${DOCS_RAW_URL}/glossary.md
The guide to the site's other data: ${base}/llms.txt
`;
}
