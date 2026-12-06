/**
 * The text of /llms.txt: what an AI agent or a script needs before it reads this deployment's data. What the data is,
 * what it can't show, how to word an answer, and every public route as an absolute URL with its size, so a client
 * that may only follow links it has seen can still reach them.
 *
 * Pure: the route (app/llms.txt/route.ts) supplies the origin and the tip. It names no pool: examples use made-up
 * names, as the glossary does. `GUIDE_API_ROUTES` is checked against app/api/ by the test, so the list can't drift.
 * The wording was tested by giving the file to agents with no other knowledge and reading where they went wrong.
 */

export const REPO_URL = "https://github.com/bboerst/stratum-work";
/** The docs as plain Markdown: a client reads these more reliably than GitHub's HTML pages. */
export const DOCS_RAW_URL = "https://raw.githubusercontent.com/bboerst/stratum-work/main/docs";

/** Every route under /api the guide names (the directory under app/api/). */
export const GUIDE_API_ROUTES = [
  "blocks", "block-template-matches", "block-pool-first-seen", "template-providers", "forks", "stale-blocks",
  "pools", "tx", "analysis-data", "mining-notify", "stream",
] as const;

export interface AgentGuideOptions {
  /** The site's origin, e.g. "https://stratum.work" (no trailing slash needed). */
  origin: string;
  /** The active chain's tip height, when the database could be read. */
  tipHeight?: number | null;
  /** Where the live stream is served (lib/streamEndpoint.ts): a path on this origin, or an absolute URL. */
  streamEndpoint?: string;
}

const thousands = (n: number) => n.toLocaleString("en-US");

export function agentGuide({ origin, tipHeight, streamEndpoint = "/api/stream" }: AgentGuideOptions): string {
  const base = origin.replace(/\/+$/, "");
  const stream = /^https?:\/\//i.test(streamEndpoint) ? streamEndpoint : `${base}/${streamEndpoint.replace(/^\/+/, "")}`;
  const hasTip = typeof tipHeight === "number" && Number.isInteger(tipHeight) && tipHeight > 0;
  const h = hasTip ? String(tipHeight) : "HEIGHT";
  const next = hasTip ? String((tipHeight as number) + 1) : "HEIGHT+1";
  const tipLine = hasTip
    ? `The active chain's tip was height ${thousands(tipHeight as number)} when this file was generated; the per-height links below use it. If the tip has moved, use the new height.`
    : `Take the current height from ${base}/api/blocks?n=1 and put it in place of HEIGHT in the per-height links below.`;
  const methodology = `${DOCS_RAW_URL}/methodology.md`;
  const glossary = `${DOCS_RAW_URL}/glossary.md`;

  return `# stratum.work

> stratum.work records the block templates Bitcoin mining pools send their miners: each pool's proposal for the next block, exactly as the pool sent it. This file is for AI agents and scripts. It says what the data is, what it cannot show, and how to read it.

Everything is read-only JSON over GET. No key is needed. ${tipLine}

- Glossary (short; read it before naming a pool): ${glossary}
- Methodology (long; read the sections this file names): ${methodology}

## What the data is

- **Templates.** Collectors connect to pools over Stratum, as a miner would, and store every \`mining.notify\` message with the time it arrived. One message is one template.
- **Blocks.** A Bitcoin node supplies every block, the pool that mined it, stale blocks and reorgs.
- **Transactions.** A mempool recorder supplies when the node first saw each transaction, its fee and size, and how it left the mempool.

Four words are four kinds of evidence, and mixing them up turns a guess into a claim:

- **feed**: the templates we collect from one pool endpoint, under our own label for it. Not a claim that the pool built them.
- **pool**: who a block or template pays or names (its payout address or coinbase tag). Not a claim about who chose the transactions.
- **template provider**: whatever chooses a template's transactions. Several feeds can have one.
- **operator**: the company or people running a pool or a template provider. This data never decides that.

In the API, a **feed's label** is what \`pool_name\`, \`poolName\`, \`feeds\`, a fork episode's \`pools\` and a match's \`pool\` hold. A **pool's name** is what a block's \`mining_pool\` and \`pool\`, and \`payers\`, hold. The two can differ only in spelling ("PoolA" the feed, "Pool A" the pool): keep each as written.

## Why template providers matter

A pool's name says who is paid, not who chose the transactions. The parties that decide what goes into Bitcoin's blocks are the template providers, and there are fewer of them than there are pool names. When a provider has a problem, every feed it serves has it at the same moment.

## What the data cannot show

Read this before concluding anything.

- **A template does not list its transactions.** It carries merkle branches. They tell you whether two templates carry the same transaction set, and they name the first transaction after the coinbase. The rest cannot be enumerated from a template.
- **Identical transaction sets show a shared template provider and nothing more.** Not shared ownership, not an agreement, not a reason.
- **A feed is not a pool.** A feed's templates can pay or name another pool (a proxy pool).
- **Partial overlap is not explained.** A feed with a provider of its own can still share some transaction sets with other feeds, below the bar for sharing a provider. Report it as observed, with the counts and the heights you read; the data gives no cause.
- **We see what our connections receive.** A pool we don't collect from appears only through its blocks ("not on our feeds"). A feed missing from a stretch of heights can be a gap in collection, not a change at the pool.
- **Some feeds are excluded from the live site.** Their work above the tip is never served, and \`/api/mining-notify\` leaves them out at every height; the analysis routes include them at or below the tip (methodology, "Pools excluded from the live site"). A feed absent above the tip has not necessarily stopped.
- **Not every template is for Bitcoin.** Some endpoints also send other chains' work, at heights far from Bitcoin's. Take the tip from \`/api/blocks\`, never from the highest template height.
- **Arrival times have a measured error.** Across two collector machines, differences under about 11 ms (up to about 36 ms) aren't meaningful (methodology, "Clocks"). A block's \`timestamp\` is its header's time, set by the miner: not when it arrived.
- **Connection identifiers are masked.** \`extranonce1\` is replaced by a pseudonym that keeps its length and its equality within a pool.

## How to answer a question

1. Start with the small routes. They already apply the documented rules.
2. Check that a summary is current: compare its \`tip_height\` with the tip from \`/api/blocks?n=1\`. If it lags, say the summary didn't cover the newest blocks; don't report "none found".
3. If you can run a shell, check a summary against a sample of heights with the per-height routes (megabytes each: \`curl\` and \`jq\`, not a chat fetch tool). A summary can be right and still leave something out.
4. Say what kind each statement is: **observed** (recorded as received), **verified** (proven by a commitment, such as a merkle path) or **modelled** (rests on a stated assumption). See the methodology, "Kinds of values". The pool that mined a block is identified from its coinbase; the grouping into template providers is modelled, from observed sets.
5. Give ranges in block heights and difficulty epochs (2,016 blocks; epoch N starts at height N × 2,016), with dates alongside. Quote each URL you read, with its \`tip_height\` and \`generated_at\` (milliseconds since 1970) when the response has them, otherwise with the tip height and the time you read it, so a reader can repeat it.
6. Compare with what is routine before calling something unusual: read the same route for the 10 or 20 heights before.
7. Use the glossary's words. "These feeds share a template provider" is a statement about the data. "These pools collude" and "Pool A owns Pool B" are not: this data can't support them.
8. Say what you could not determine, and how many heights you read.

## Small routes

| URL | Returns | Size |
|---|---|---|
| ${base}/api/blocks?n=20 | \`blocks\`: the latest blocks, newest first, each with the pool that mined it (\`mining_pool\`, and how it was identified), header time, size, transaction count and findings (\`analysis.flags\`). Older ones: \`&before=<height>\`; one block: \`&height=<height>\` | 1 KB a block |
| ${base}/api/block-template-matches?height=${h} | Which stored templates the block at a height was built from: \`state\` (\`verified\`, \`empty_block\`, \`no_match\`, \`unknown\`), the feeds whose templates carried its exact transaction set (\`matches\`), otherwise how far the closest set agreed (\`closest\`), and when the block reached our node (\`seen_ms\`). Methodology, "Blocks" | under 2 KB |
| ${base}/api/block-pool-first-seen?height=${h} | When each feed's first template for a height arrived: \`firstSeenTimestamp\` (hex nanoseconds since 1970, as received), \`firstSeenLatencyMs\` (that connection's latency estimate, not subtracted) and \`reliable\` (the feed also had a template at the height before, so its collector was connected when this height began) | about 3 KB |
| ${base}/api/template-providers?range=6e | Blocks by template provider (fields below). \`range=26e\` and \`range=all\` give more epochs | 40 KB (6e), 100 KB (26e), 210 KB (all) |
| ${base}/api/forks?view=providers | Per difficulty epoch, the template providers and the feeds each serves: \`epochs[N]\` is a list of feed lists, one per provider, a feed on its own included. Only epochs that have a fork | about 20 KB |
| ${base}/api/forks?range=6e | Templates built on a parent other than the active chain's block, as episodes: height, feeds, duration, kind, and \`provider_groups\` (the episode's feeds by template provider). Methodology, "Forks". All history in a few KB: \`/api/forks?view=strip\`. One episode in detail: \`/api/forks?parent=<the parent's block hash>\` | about 25 KB |
| ${base}/api/stale-blocks?n=20 | Recent stale blocks with the feeds that built on them | about 60 KB |
| ${base}/api/analysis-data?interesting=true | Blocks that have findings | about 125 KB |
| ${base}/api/pools | Pool definitions: names, coinbase tags (\`tags\`) and payout addresses (not every pool has addresses) | about 25 KB |
| ${base}/api/tx?txids=<txid>,<txid> | Transactions as the node saw them: fee, size, fee rates, first seen, how each left the mempool. Up to 100 txids | small |

### Reading /api/template-providers

The route counts **blocks**, per template provider. Methodology, "Template providers", has the rules.

- \`columns\`: one entry per difficulty epoch (\`label\` is the epoch's first height, \`title\` its range and dates), then \`now\` (the last 144 blocks). \`range\` only limits these.
- \`pies\`: trailing windows (the last 144, 2,016, 12,096 and 52,416 blocks, and all). Each block is counted with its own epoch's grouping, so a pie mixes epochs: use \`columns\` to say what was true in one epoch.
- Each entry's \`groups\`: one per template provider that had blocks. \`n\` blocks; \`pools\` the pools whose blocks were counted; \`payers\` the pools its templates pay; \`feeds\` the feeds that carried its templates; \`name\` the lead pool plus "+N" for N further pools paid; \`kind\` is \`producer\` (a template provider), \`miner\` (the miner built the template; \`creators\` and \`via\` say who and through which pool) or \`other\` (not on our feeds, or unidentified).
- A provider with no blocks in the window has no group, so a feed can be missing here without having stopped. \`/api/forks?view=providers\` lists every feed.
- Feeds are grouped through **nodes** (a feed together with the pool its templates pay). Two feeds in one group need not share sets with each other directly: say "one template provider serves these feeds", not "these two feeds receive the same sets", unless you checked the pair.
- \`from_height\` and \`heights_counted\` say how far back transaction sets have been counted, not the range you asked for.

The per-pair counts behind the grouping are stored but not served yet. To measure the overlap between two feeds yourself, sample heights with the per-height routes.

## Per-height routes (large)

| URL | Returns | Size |
|---|---|---|
| ${base}/api/mining-notify?height=${h} | A JSON array of the templates received for a height, as stored, one stream per feed (\`&connections=all\` for every connection) | 0.1 to 6 MB |
| ${base}/api/analysis-data?height=${h} | The same templates with decoded fields (coinbase outputs, tags, first transaction) and the block | 3 to 5 MB |
| ${stream} | Server-Sent Events: live templates and block events | endless |

- Templates at height h are the work for the block after the block at h − 1. A height stops changing two hours after its block; cache what you read at older heights.
- Who a template pays is in its coinbase (decoded in \`analysis-data\`; methodology, "Who a template pays").
- Two templates carry the same transaction set when their \`merkle_branches\` are equal, exactly. Leave out templates with no branches: every feed sends that empty set right after a block.

## Worked examples

### "Which pools might have a relationship?"

1. GET ${base}/api/forks?view=providers and take the newest epoch. A list with several feeds is one template provider serving them all.
2. GET ${base}/api/template-providers?range=6e and take the last full epoch in \`columns\` (the entry before \`now\`). A group with several \`payers\` is one provider whose templates pay several pools; \`n\` says how many blocks that is.
3. Compare the earlier epochs to say since when. A group that is absent from an epoch had no blocks there, or its feed wasn't collected: say you can't tell which.
4. With a shell, check a few heights in that epoch: group templates by \`merkle_branches\` and count the sets each pair of feeds has in common. Report the counts and how many heights you read.
5. Say what it doesn't show: who runs the provider, or why the feeds share it. The grouping is modelled from observed sets.

### "Tell me something interesting about the last block."

1. GET ${base}/api/blocks?n=1 for the block: its height, the pool that mined it, its size and transaction count, and its findings when it has any.
2. GET ${base}/api/block-template-matches?height=${h} (the block's height). Did any feed hand out exactly this block's transaction set beforehand, and which feeds? Or was the block built from a set none of our feeds received?
3. GET ${base}/api/block-pool-first-seen?height=${next} (the block's height plus one). Work for the next height builds on the block, so this is when each feed switched to it: who had it first, relative to the others and to \`seen_ms\`, and how long the slowest took. Count only \`reliable\` rows, and remember the clock error.
4. GET ${base}/api/forks?range=6e and look for an episode at either height: feeds that kept building on another parent. Check its \`tip_height\` first.
5. Read steps 2 and 3 for the 10 or 20 heights before, so you can say what is routine. Empty templates in the first seconds after a block are normal; so is one provider's feeds switching together.
6. With a shell, read ${base}/api/analysis-data?height=${h} for what each feed was handing out when the block was found.

## Limits and manners

- One or two requests per second. Cache what you fetch.
- Past heights can be budgeted per client on the per-height routes, \`block-pool-first-seen\` and \`block-template-matches\`. Over the budget the answer is \`429\` with \`Retry-After\` (seconds): wait that long. The tip and the two heights above it are always free, and so are the last heights you already asked about.
- Summary routes are recomputed every few minutes; asking more often returns the same answer.
- For bulk reads, run your own instance: the collector, schema and example SQL are in the repository's README, "Running it for data analysis": ${REPO_URL}#running-it-for-data-analysis

## Check it, or correct it

The site is open source: ${REPO_URL}. The server stores and forwards the raw messages; decoding happens in the open, so anything shown can be checked against what the pool sent. If a number here is wrong, or you found something the data shows, open an issue: ${REPO_URL}/issues
`;
}
