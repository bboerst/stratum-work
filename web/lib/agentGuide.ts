/**
 * The full reference (/llms/guide, by section; the short guide is agentGuide below, /llms.txt): what an AI agent or a script needs before it reads this deployment's data. The rules for an
 * answer first (a fetch tool that summarises pages keeps the top), then what the data is, what it can't show, and
 * every public route as an absolute URL with its size, so a client that may only follow links it has seen can still
 * reach them. For one block or height it sends the client to the height digest first (/llms/height/<h> as text,
 * /api/height-digest as JSON: lib/heightDigest.ts), which already compares the height with the heights before it.
 *
 * Pure: the route (app/llms.txt/route.ts) supplies the origin and the tip. It names no pool: examples use made-up
 * names, as the glossary does. `GUIDE_API_ROUTES` is checked against app/api/ by the test, so the list can't drift.
 * The wording was tested by giving the file to agents with no other knowledge and reading where they went wrong.
 */

export const REPO_URL = "https://github.com/bboerst/stratum-work";
/** The docs as plain Markdown: a client reads these more reliably than GitHub's HTML pages. */
export const DOCS_RAW_URL = "https://raw.githubusercontent.com/bboerst/stratum-work/main/docs";
/** The public Parquet datasets (DATASETS.md): stratum.work's, whichever deployment serves the guide. */
export const DATASETS_URL = "https://data.stratum.work";
export const DATASETS_DOC_URL = "https://raw.githubusercontent.com/bboerst/stratum-work/main/DATASETS.md";
const DATASETS_HOST = new URL(DATASETS_URL).host;

/** The line a chat-access answer ends with when it needed more than the text pages: both domains, exact. */
const setupLine = (host: string) =>
  `This answer uses stratum.work's published summaries. For a deeper analysis, let your assistant run code with access to ${host} and ${DATASETS_HOST}: on claude.ai, add both under Settings > Capabilities (allowed domains), each as its own exact entry, and turn on code execution; or ask a coding agent such as Claude Code.`;

/** Every route under /api the guide names (the directory under app/api/). */
export const GUIDE_API_ROUTES = [
  "blocks", "block-template-matches", "block-pool-first-seen", "template-providers", "forks", "stale-blocks",
  "pools", "pool-addresses", "tx", "analysis-data", "mining-notify", "stream", "height-digest",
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

/** The full reference (/llms/guide, by section): everything the short guide leaves out. */
export function agentReference({ origin, tipHeight, streamEndpoint = "/api/stream" }: AgentGuideOptions): string {
  const base = origin.replace(/\/+$/, "");
  const host = new URL(base).host;
  const stream = /^https?:\/\//i.test(streamEndpoint) ? streamEndpoint : `${base}/${streamEndpoint.replace(/^\/+/, "")}`;
  const hasTip = typeof tipHeight === "number" && Number.isInteger(tipHeight) && tipHeight > 0;
  const h = hasTip ? String(tipHeight) : "HEIGHT";
  const next = hasTip ? String((tipHeight as number) + 1) : "HEIGHT+1";
  const tipLine = hasTip
    ? `The active chain's tip was height ${thousands(tipHeight as number)} when this file was generated; the per-height links below use it. If the tip has moved, use the new height.`
    : `Take the current height from ${base}/api/blocks?n=1 and put it in place of HEIGHT in the per-height links below.`;
  // the digest takes "last" for the tip, so its links work even when the tip couldn't be read
  const digestHeight = hasTip ? String(tipHeight) : "last";
  const digestText = `${base}/llms/height/${digestHeight}`;
  const digestJson = `${base}/api/height-digest?height=${digestHeight}`;
  const methodology = `${DOCS_RAW_URL}/methodology.md`;
  const glossary = `${DOCS_RAW_URL}/glossary.md`;

  return `# stratum.work: the full reference for AI agents

> stratum.work records the block templates Bitcoin mining pools send their miners: each pool's proposal for the next block, exactly as the pool sent it. This is the full reference for AI agents and scripts: what the data is, what it cannot show, every route and how to read it. Read the short guide first, ${base}/llms.txt; fetch this one section at a time from ${base}/llms/guide.

Everything is read-only, over GET: JSON under \`/api\`, plain text with Markdown inside under \`/llms\` (this file included). No key is needed. ${tipLine}

- **Which feeds share a template provider? Start here:** ${base}/llms/providers (text, about 15 KB: the last full difficulty epoch and the current one) or ${base}/api/template-providers/evidence (the same evidence as JSON, one epoch).
- **Forks, or work that could never make a valid block? Start here:** ${base}/llms/forks (text, about 16 KB: every episode of invalid work with its numbers, page and picture, then recent forks) or ${base}/api/forks?view=strip (JSON).
- **One block or height? Start here:** ${digestText} (text, under 10 KB) or ${digestJson} (the same as JSON, 10 to 13 KB). ${base}/llms/height/last is always the tip, as text, for a client that can't fetch JSON. The digest lists what departs from the 20 heights before first, and what is routine last.
- Glossary (short; read it before naming a pool): ${glossary}
- Methodology (long; read the sections this file names): ${methodology}

## Your setup: check it first

What you can do here depends on two things: whether you can run code, and whether that code can reach this site. Find out once, at the start:

1. **If you have a shell or a code tool,** run \`curl -sI ${base}/api/blocks?n=1\` (or fetch it from your code). An HTTP 200 means **full access**. A 403 from a proxy, a connection error, or no code tool at all means **chat access**. With full access, also run \`curl -sI ${DATASETS_URL}/index.json\`: a 200 means you can query the bulk data ("Bulk data" below); a 403 means ${DATASETS_HOST} isn't allowed yet.
2. **Full access:** read the JSON routes as written, compute what the question needs with your own code, and draw your figures from the results. Use the text pages too, as a starting point. For a question over many heights, several difficulty epochs or all history, query the bulk data instead of reading heights one by one. Nothing limits you to the questions this file foresees: the worked examples below are starting points, not the edge of what the data can answer.
3. **Chat access:** answer from the text pages under \`/llms\`. They hold the numbers as written, so you can quote and chart them. When the question needs more than they hold (a new measurement, many heights, a comparison the pages don't make), say so once, at the end of your answer, in these words:

   > ${setupLine(host)}

   Say it once per conversation, and not at all when the text pages answered the question in full. Don't make up a workaround or describe the site instead.

## Rules for every answer

1. **No data, no answer.** Everything you say must come from a response you read on this site. Read the tip first and give its height and block hash in your answer: ${base}/api/blocks?n=1, or ${base}/llms/height/last (the tip's digest, as plain text, with its height and hash; it serves for a question about the last block too). If you could read neither (your tool was refused, or gave you only this file or the home page), say exactly that, give the reader the link to open, and stop. Don't describe the site instead, and don't turn what the home page happens to show into a finding.
2. **Say what the data shows, in the glossary's words.** Write "one template provider serves these feeds". Don't write "upstream", "gets Pool A's templates", "colludes with" or "owns": the data shows no direction, no agreement and no ownership. Which feed received a shared set first is not a direction either: arrival order depends on our connections.
3. **Don't call a pool "independent".** A feed in a group of its own has a template provider of its own on our feeds. It can still share some transaction sets with other feeds, and a pool can have feeds we don't collect.
4. **Say what kind each statement is:** **observed** (recorded as received), **verified** (proven by a commitment, such as a merkle path) or **modelled** (rests on a stated assumption or a threshold). See the methodology, "Kinds of values". The pool that mined a block is **inferred** (a stated rule applied to stored facts: its coinbase against the public pool list), as the height digest marks it; the grouping into template providers is modelled, from observed sets.
5. **Give positions and ranges in block heights,** with dates alongside. A difficulty epoch is 2,016 blocks; epoch N starts at height N × 2,016, and the API names an epoch by its number or its first height.
6. **List your sources** in the references at the end of the answer: the site's page for each fact first (the page a reader can open), then each URL you read, with its \`tip_height\` and \`generated_at\` (milliseconds since 1970) when the response has them, otherwise with the tip height and the time you read it, so a reader can repeat it.
7. **Check that what you read is current.** Compare a summary's \`tip_height\` with the tip from \`/api/blocks?n=1\`; if it lags, say the summary didn't cover the newest blocks, don't report "none found". Read the tip again before you answer: a block arrives about every ten minutes.
8. **Compare with what is routine** before calling something unusual. For one height the digest has done it: its departures are the values outside the 20 heights before, and when it lists none, "an ordinary height" is the answer. For anything else, read the same route for the 10 or 20 heights before, and see "Routine, not a finding" below.
9. **Say what you could not determine,** how many heights you read, and whether your tool gave you the JSON itself or a summary of it, briefly, in a Limits section before the references.
10. **Every answer has at least one figure,** a chart you draw from the numbers you read, with a caption, and links the page that shows it ("Pages and pictures" below).
11. **Write it like a short encyclopedia article,** with a lead, sections, figures and numbered references, not as a log of your work ("Writing the answer" below).

## Writing the answer

The rules above say what you may claim. This says how to tell it: **like a short encyclopedia article**, with references and pictures, that someone who has never heard of Stratum can read. Use this shape:

\`\`\`markdown
# <a title that answers the question>

<Lead: two to four sentences that answer it on their own, with the heights, dates and the one number that matters [1].>

## <First example or theme>
<A short story: what was sent, by which feeds, when, for how long, how it ended [2].>

<Figure 1: your chart (see below).>
*Figure 1. <What it shows, at which heights, and where the numbers come from.> The site's own picture: <the card's link>.*

## <Second example or theme>
…

## Limits
<What the data can't tell, in two or three sentences.>

## References
1. <The site's page>: <what it shows>. Read at tip <height>, <date>.
2. …
\`\`\`

- **Lead section first:** two to four sentences that answer the question on their own: what happened, to whom, when (block heights with dates), how it ended and why it matters. A reader who stops there has the answer.
- **Then a section per example or theme,** under a heading, told as a short story: what was sent, by which feeds, when, for how long, how it ended. Pick the best few and tell each well, rather than listing every row; say how many there were in all and why you chose these (the newest, the largest, the strangest). Explain each term in passing the first time ("an empty template: work with no transactions in it").
- **Dig past the summary.** There is almost always more than the first table shows. For each example you tell, read its detail (for a fork or invalid work, ${base}/llms/forks/<height>, feed by feed) and find the turning points: what each feed was doing before, who switched first, who went back and when, who stayed and until what, which templates were the bad ones, what the next block changed. Tell those as the story; contrasts between feeds are usually the most interesting part.
- **At least one figure you draw, with a caption.** Many chat clients don't show an image from another site, so draw the chart yourself (an artifact, an inline SVG or your chart tool) from values read as written: the JSON itself, or the numbers a /llms text page states (/llms/forks ends with a "Chart data" table for this). Put block heights on the horizontal axis. Under it, a caption: what it shows, at which heights, and the site's own picture for it as a link (a fork or invalid work: the episode's card; template providers: the providers card).
- **References, numbered, to the site's pages.** Cite each fact inline, like [1], and end with a **References** list of pages a reader can open and read: \`/forks/<height>\`, \`/height/<height>\`, \`/providers\`, \`/forks\`. Give a /llms page or an API route only when no page shows the fact, and then after the page. Each with its tip height and when you read it.
- **Use the question's words, not the API's.** No field names, route names or finding keys in the prose: "an empty template that paid itself 0.011 BTC more than the block reward allows", not \`invalid_coinbase_no_merkle\`. Amounts in BTC, durations in seconds or minutes.
- **Keep the method out of the article.** Don't narrate which routes you read or how. The kind of a statement can be one word in the sentence ("recorded", "inferred"). What you couldn't determine goes in a short **Limits** section before the references (rules 6 and 9).

## What the data is

- **Templates.** Collectors connect to pools over Stratum, as a miner would, and store every \`mining.notify\` message with the time it arrived. One message is one template.
- **Blocks.** A Bitcoin node supplies every block, the pool that mined it, stale blocks and reorgs.
- **Transactions.** A mempool recorder supplies when the node first saw each transaction, its fee and size, and how it left the mempool.

Four words are four kinds of evidence, and mixing them up turns a guess into a claim:

- **feed**: the templates we collect from one pool endpoint, under our own label for it. Not a claim that the pool built them.
- **pool**: who a block or template pays or names (its payout address or coinbase tag). Not a claim about who chose the transactions.
- **template provider**: whatever chooses a template's transactions. Several feeds can have one.
- **operator**: the company or people running a pool or a template provider. This data never decides that.

In the API, a **feed's label** is what \`pool_name\`, \`poolName\`, \`feeds\`, a fork episode's \`pools\` and a match's \`pool\` hold. A **pool's name** is what a block's \`mining_pool\` and \`pool\`, and \`payers\`, hold. The two are often spelled differently ("PoolA" the feed, "Pool A" the pool), sometimes named differently and sometimes identical: keep each as written, and don't match one against the other by spelling. Which pool a feed's templates pay, per difficulty epoch, is in ${base}/api/template-providers/evidence (its \`nodes\`); for one template, it is in that template's coinbase.

## Why template providers matter

A pool's name says who is paid, not who chose the transactions. The parties that decide what goes into Bitcoin's blocks are the template providers, and there are fewer of them than there are pool names. When a provider has a problem, every feed it serves has it at the same moment.

## What the data cannot show

Read this before concluding anything.

- **A template does not list its transactions.** It carries merkle branches. They tell you whether two templates carry the same transaction set, and they name the first transaction after the coinbase. The rest cannot be enumerated from a template.
- **Identical transaction sets show a shared template provider and nothing more.** Not shared ownership, not an agreement, not a reason, and not which pool the provider belongs to.
- **A feed is not a pool.** A feed's templates can pay or name another pool (a proxy pool).
- **Partial overlap is not explained.** A feed with a provider of its own can still share some transaction sets with other feeds, below the bar for sharing a provider, and a block can match the set of a feed in another group. Report it as observed, with the counts and the heights you read; the data gives no cause.
- **We see what our connections receive.** A pool we don't collect from appears only through its blocks ("not on our feeds"). A feed missing from a stretch of heights can be a gap in collection, not a change at the pool.
- **A feed's connections can carry different work.** A feed has one or more connections (a, b, …), and a pool can send each one different templates, even another provider's. The summaries count every connection; the per-height routes show one stream per feed unless you ask for all (\`/api/mining-notify?height=…&connections=all\`). A one-stream sample that finds no shared sets does not refute a summary.
- **Some feeds are excluded from the live site.** Their work above the tip is never served, and \`/api/mining-notify\` leaves them out at every height; the analysis routes include them at or below the tip (methodology, "Pools excluded from the live site"). A feed absent above the tip has not necessarily stopped.
- **Not every template is for Bitcoin.** Some endpoints also send other chains' work, at heights far from Bitcoin's. Take the tip from \`/api/blocks\`, never from the highest template height.
- **Arrival times have a measured error.** Across two collector machines, routine steady-state differences under about 13–15 ms (99th percentile ~16 ms) aren't meaningful, and rare transient clock steps have pushed the two-machine bound to 42–77 ms (methodology, "Clocks"). A block's \`timestamp\` is its header's time, set by the miner: not when it arrived.
- **Our own connection's identifiers are masked.** \`extranonce1\` is replaced by a pseudonym that keeps its length and its equality within a feed, and our own account name in a feed's coinbase text shows as \`*\` characters. A coinbase rebuilt from served data has the right layout and outputs, not the pool's transaction id (methodology, "What is recorded").

## Routine, not a finding

These are true of almost every block. Reporting one as interesting misleads the reader.

- **Feeds share the same first transaction.** It is usually the best-paying transaction in the mempool, so builders that have nothing to do with each other put the same one first. It says nothing about shared transaction sets: only equal merkle branches do.
- **Feeds have different merkle branches.** Different template providers build different sets from the same mempool. That is the normal case, not a divergence.
- **Empty templates in the first seconds after a block.** The usual reading (inferred, not measured) is that the pool mines on the new block before it has validated it.
- **Feeds change at the same moment.** One provider's feeds do, and many feeds refresh on a timer that restarts at each block.
- **A block with no matching template.** Common: a pool we don't collect, or work sent to connections we don't hold.
- **Every feed builds on the same parent.** A different parent is a fork; the same one is every other block.

Something is worth telling when it departs from that feed's or pool's own routine, and you have read enough earlier heights to say so. The height digest lists these same six last, under "Routine at almost every height: not findings", and never as a departure.

## How to work

1. For one block or height, start with the height digest (${digestText}); for anything else, with the small routes. They already apply the documented rules.
2. If you can run a shell, check a summary against a sample of heights with the per-height routes (megabytes each: \`curl\` and \`jq\`, not a chat fetch tool). A summary can be right and still leave something out.
3. If your fetch tool summarises what it reads, ask it for the exact field values, and say so in your answer.

## Pages and pictures

Link the page that shows what you describe, next to the statement, so the reader can look for themselves. The pages draw in the browser: link them, don't try to read them.

| What you describe | Page |
|---|---|
| One block or height: its templates per feed, when each feed switched to it, the template the block was built from | ${base}/height/${h} |
| A fork: feeds building on a parent other than the active chain's block | ${base}/forks/<height> opens the most notable episode at that height; ${base}/forks shows them all on a block-height axis |
| Which feeds share a template provider, and each provider's share of blocks, by epoch | ${base}/providers, or ${base}/providers/<height> for the epoch holding that height |
| What every feed is sending right now | ${base}/ |
| When each feed's templates arrive, live | ${base}/timing |
| Which feeds carry the same merkle branches right now | ${base}/sankey |

Every answer has at least one figure. Choose what it shows so that it carries something the prose doesn't: several episodes, feeds or pools compared, a change across heights, a sequence in time. One idea per figure; a figure of two numbers says nothing a sentence doesn't, so pick a comparison.

- **Use the site's own image where there is one.** A fork episode has a card, ${base}/forks/<height>/opengraph-image (PNG, 1,200 × 630): the parent, the blocks beside it, how many feeds built on it and for how long.
- **If you draw one yourself,** draw only values you read as written: from the JSON itself, or the numbers a /llms text page states (they are written to be quoted, so a summarising tool keeps them), never from a tool's summary of JSON. Put positions on a block-height axis and name feeds and pools as the API does. Under the picture, name the route it came from, its \`tip_height\`, and the kind of value it shows (observed, verified or modelled).
- **Use the site's own page for template providers.** ${base}/providers draws blocks per template provider by difficulty epoch and lists one epoch's providers with the feeds each serves and the pools its templates pay; ${base}/providers/<height> opens the epoch holding that height. Its card, ${base}/providers/<height>/opengraph-image (PNG, 1,200 × 630), shows that epoch's providers with their block share and feeds (${base}/providers/opengraph-image: the current epoch once it has 144 blocks, else the last full one).

## Small routes

Read the first two before anything else about one block or height, and the next two before anything about template providers. The per-height routes further down are only for detail the digest doesn't hold: each template, its coinbase outputs, the first transaction.

| URL | Returns | Size |
|---|---|---|
| ${digestText} | One height in sentences and short tables: what departs from the 20 heights before (or "Nothing"), the block and the feeds that carried its exact transaction set, per feed counts and first templates, feeds with identical sets, forks, and the routine observations last. \`last\` is the tip. Methodology, "Height digest" | under 10 KB |
| ${digestJson} | The same digest as JSON (fields below). \`height=last\` is the tip | 10 to 13 KB |
| ${base}/llms/providers | For the last full epoch and the current one, in sentences and tables: coalition counts (> 1/2 and > 1/3) with error bands and exact-match coverage; each template provider with the feeds it serves, the pool each feed's templates pay and the blocks counted for it; the sets two feeds both received; feeds whose templates pay another pool; the strongest overlaps between feeds under different providers; what the page can't show. Methodology, "Template providers" | about 15 KB |
| ${base}/api/template-providers/evidence?epoch=last | The same evidence as JSON for one epoch (fields below): \`epoch=last\` (the last full one, the default), \`current\`, or an epoch's number | 8 to 10 KB |
| ${base}/llms/forks/<height> | One fork episode feed by feed: the blocks around it (when our feeds first built on each), and per feed what it built on before, when it switched, templates sent (empty, or with an invalid coinbase), its last one, and its next work (back to its previous work, or the next block, and how long after the first feed). Same paths as the Forks page: ${base}/forks/971185 → ${base}/llms/forks/971185 | 3 to 8 KB |
| ${base}/llms/forks | Every episode of invalid work (newest first) in sentences with its numbers: when, which feeds, how many templates, how long, invalid coinbase payouts in BTC (over the subsidy or out-of-bounds outputs), and its page and picture; then the recent forks as a table and counts by kind. Methodology, "Forks" | about 16 KB |
| ${base}/api/blocks?n=20 | \`blocks\`: the latest blocks, newest first, each with the pool that mined it (\`mining_pool\`, and how it was identified), header time, size, transaction count and findings (\`analysis.flags\`; absent when there are none). Older ones: \`&before=<height>\` (that height included); one block: \`?height=<height>&n=1\` (without \`n=1\`, the blocks around it) | 1 KB a block |
| ${base}/api/block-template-matches?height=${h} | Which stored templates the block at a height was built from (fields below). Methodology, "Blocks" | under 3 KB |
| ${base}/api/block-pool-first-seen?height=${h} | When each feed's first template for a height arrived: \`firstSeenTimestamp\` (hex nanoseconds since 1970, as received), \`firstSeenLatencyMs\` (that connection's latency estimate, not subtracted) and \`reliable\` (the feed also had a template at the height before, so its collector was connected when this height began). Above the tip, excluded feeds are left out. VPN connections never count for a time anywhere on the site (their arrivals include the tunnel): a feed seen only through them has no first seen here, and an episode only they saw has \`first_ms\`, \`last_ms\` and \`duration_ms\` null in /api/forks | about 3 KB |
| ${base}/api/template-providers?range=6e | Blocks by template provider (fields below). \`range=26e\` and \`range=all\` give more epochs | 40 KB (6e), 100 KB (26e), 210 KB (all) |
| ${base}/api/forks?view=providers | Per difficulty epoch, the template providers and the feeds each serves: \`epochs[N]\` is a list of feed lists, one per provider, a feed on its own included. Only epochs that have a fork, so its newest epoch can be older than the current one; it carries no \`tip_height\` | about 20 KB |
| ${base}/api/forks?range=6e | Templates built on a parent other than the active chain's block, as episodes: height, feeds, duration, kind, and \`provider_groups\` (the episode's feeds by template provider). Methodology, "Forks". All history in a few KB: \`/api/forks?view=strip\`, \`rows\` newest first, each \`[position, height, kind, invalid, key]\`: \`height\` is the one \`/forks/<height>\` takes, \`key\` the parent's block hash. One episode in detail: \`/api/forks?parent=<the parent's block hash>\` | about 25 KB |
| ${base}/api/stale-blocks?n=20 | Recent stale blocks with the feeds that built on them | about 60 KB |
| ${base}/api/analysis-data?interesting=true | Blocks that have findings: forks and templates with an invalid coinbase. Not every kind of invalid work: for that, read \`/api/forks?view=strip\` (its \`invalid\` column) | about 125 KB |
| ${base}/api/pools | Pool definitions: names, coinbase tags (\`tags\`) and payout addresses (not every pool has addresses) | about 25 KB |
| ${base}/api/pool-addresses | Payout address to pool name, for naming who a coinbase output pays: the listed addresses plus those recent blocks pay (methodology, "Who a template pays"). Pools excluded from the live site are left out | about 13 KB |
| ${base}/api/tx?txids=<txid>,<txid> | Transactions as the node saw them: fee, size, fee rates, first seen, how each left the mempool. Up to 100 txids | small |

Each web process computes its own summaries, every few minutes, so two reads of one route can differ: use the one with the higher \`tip_height\`.

### Reading /api/height-digest

- \`state\`: \`mined\`, \`being_mined\` (the tip + 1: every count is so far) or \`above_tip\`. \`final\` is true once the height's receive window has closed and its template counts can't change.
- \`departures[]\`: what lies outside the 20 heights before, by \`kind\` (\`finding\`, \`empty_block\`, \`block_size\`, \`fork\`, \`feed_absent\`, \`feed_new\`, \`first_template_late\`, \`empty_long\`, \`only_empty\`, \`rate\`, \`pair_new\`, \`pair_gone\`, \`mid_height_change\`), each with the numbers it rests on. They are modelled: thresholds we chose (stored findings, forks, empty blocks and mid-height template changes are observed). An empty list is an answer.
- \`block\`: the active chain's block (\`pool\` inferred, \`identified_by\`, \`seen_ms\`, \`transactions\`, \`size\`, \`findings\`) and \`match\`, the feeds whose templates carried exactly its transaction set (verified), as in \`/api/block-template-matches\`.
- \`feeds[]\`: per feed, over every connection: \`templates\`, \`sets\`, \`empty_ms\` (only empty templates for that long), \`first_ms\` (after the earliest feed's; only meaningful when \`reliable\`; null when only VPN connections had the feed's templates), \`parents\`, per-minute rates, and \`base\`, that feed's medians over the heights before. \`absent_feeds[]\`: usually there, not here.
- \`pairs[]\`: two feeds with identical non-empty sets at this height, and how often before. One height is not a template provider in common: that is judged per epoch.
- \`baseline\`: the heights before (\`from_height\`, \`to_height\`) as \`{median, min, max, n}\`. \`forks\`: episodes at the height from the Forks summary, with the \`tip_height\` it was computed at.
- Errors: 400 for a height that is not a positive integer or \`last\`, 404 for \`last\` with no block stored, 429 over the budget (below).

### Reading /api/template-providers

The route counts **blocks**, per template provider. Methodology, "Template providers", has the rules.

- \`read_me\` (first, in this route and the evidence route): the rules below in four lines, so a tool that summarises the JSON keeps them.

- \`columns\`: one entry per difficulty epoch (\`label\` is the epoch's first height, \`title\` its range and dates), oldest first, including the current epoch so far (its \`title\` says so, and \`tot\` is under 2,016): treat the last entry as provisional. The last full epoch is the one before it. \`range\` only limits \`columns\`. Each column also carries block-credit coverage (\`proven\`: unique exact transaction-set matches; \`tiebreak\`: multi-provider matches resolved by paid pool; \`by_name\`: pool-name fallback) and \`partial_pairs\` (unordered pairs of distinct column operator indices \`op\` whose exact mined-block sets matched above chance), which feed the per-epoch coalition counts (> 1/3 and > 1/2) and their error bands.
- \`pies\`: trailing windows (the last 144, 2,016, 12,096 and 52,416 blocks, and all; 2,016 is the default, and \`legend\` is ordered by it), each from \`from_height\` to \`to_height\` (the tip), both included. Each block is counted with its own epoch's grouping, so a pie mixes epochs: use \`columns\` to say what was true in one epoch.
- Each entry's \`groups\`: one per template provider that had blocks. \`n\` blocks; \`pools\` the pools whose blocks were counted; \`payers\` the pools its templates pay; \`feeds\` the feeds that carried its templates; \`hatched\` is true when it pays more than one pool; \`kind\` is \`producer\` (a template provider; column entries also carry its joined operator unit index \`op\` and exact-match proven count \`proven_n\`), \`miner\` (the miner built the template; \`creators\` and \`via\` say who and through which pool) or \`other\` (not on our feeds, several providers, or unidentified).
- A group's \`name\` is the pool with the most blocks in it (among the pools its templates pay, where present), plus "+N" for N further pools paid. It is a label: it does not say that pool runs the provider or that the others receive its templates.
- A block is counted for the provider whose \`(feed, pool paid)\` nodes (at least 5 sets in the epoch) carried its exact transaction set; when several providers carried it, the matched provider whose node paying the block's pool has the most sets is chosen (or unplaced as \`several providers\` if none pays that pool). Unmatched or empty blocks fall back to the provider of the node paying the block's pool with the most sets in the epoch. A block's coinbase pool never changes.
- A provider with no blocks in the window has no group, so a feed can be missing here without having stopped, and a feed whose templates pay another pool may never appear. \`/api/forks?view=providers\` lists every feed.
- Feeds are grouped through **nodes** (a feed together with the pool its templates pay). Two feeds in one group need not share sets with each other directly: say "one template provider serves these feeds", not "these two feeds receive the same sets", unless you checked the pair.
- \`from_height\` and \`heights_counted\` say how far back transaction sets have been counted, not the range you asked for. \`heights_counted\` is a little below the "All" pie's \`tot\`, mostly because the newest heights are counted once their receive window closes, two hours after their block, and their blocks are in the pies before that.

The per-pair counts behind the grouping are in \`/api/template-providers/evidence\` (below).

### Reading /api/template-providers/evidence

- One epoch: \`epoch\`, \`first_height\`, \`last_height\`, \`heights_counted\` (of 2,016), \`blocks\`, and \`complete\` (every height counted and every block stored: the numbers are final). \`tip_height\` and \`generated_at\` say when it was computed.
- \`nodes[]\`: a feed together with the pool its templates pay (\`pool\` null: unidentified), with its \`sets\` and \`templates\`, and \`provider\`, an index into \`providers\`. A feed can have several nodes.
- \`providers[]\`: the groups, most blocks first: \`feeds\`, \`payers\`, \`nodes\` (indices), \`blocks\` and \`block_pools\`. These equal \`/api/template-providers\`' groups for the epoch. \`other_blocks\` counts the blocks no provider got: miner-built, by pools not on our feeds, unidentified, and (when present) \`several_providers\`.
- \`coalition\`: per-epoch coalition summary (\`operators\`, \`partial_pairs\`, \`k50\` for > 1/2 and \`k33\` for > 1/3 each with \`k\`, \`lo\`, \`hi\`, \`unplaced_lo\`/\`unplaced_hi\`, \`partial_lo\`, \`proven_lo\`/\`proven_hi\`, \`top\`, \`top_minus_one\`, \`margin_blocks\`, \`margin_pct\`, plus credit coverage \`proven\`, \`tiebreak\`, \`by_name\`, \`miner_built\`, \`unplaced\`). See "Who would have to cooperate" in ${methodology}.
- \`pairs\`: rows \`[a, b, shared, share]\` (\`pair_fields\`): two node indices, the sets both received (observed), and that over the smaller node's sets, rounded down. Two nodes are linked at \`share_min\` (0.8) when each has at least \`sets_min\` (5) sets; a provider is a connected group of links, so two of its feeds can share little directly.
- Pools excluded from the live site are counted, as in \`/api/template-providers\`: finished heights are history. No payout address or script is served.
- Errors: 400 for an epoch that is not a number, \`current\` or \`last\`; 404 when the epoch has no counted heights (the current epoch's first two hours, or one before counting began).

### Reading /api/block-template-matches

- \`blocks[]\`: each block at the height, with \`pool\` (the pool that mined it), \`seen_ms\` (when it reached our node, milliseconds since 1970; null when that wasn't recorded) and \`state\`: \`verified\` (a stored template has exactly its transactions), \`empty_block\`, \`no_match\` (no stored template has them: a pool we don't collect, work never sent to our connections, or a gap) or \`unknown\` (not checked yet).
- Each block's \`matches[]\`: one row per feed and connection that received that exact transaction set beforehand: \`pool\` (the feed), \`connection\` (a letter; a retired connection keeps its letter), \`first_us\` (first arrival, microseconds since 1970, as text), \`timing\` (false for a VPN connection: its arrival includes the tunnel and is never compared), \`lat_ms\` (latency estimate), \`templates\`.
- A match's \`coinbase\` says how much more than the transactions agrees: \`coinbase\` (the block's coinbase is this template's), \`layout\` (this pool's coinbase layout) or \`merkle\` (the transaction set only; another pool's feed can carry the same set).
- A match on a feed other than the mining pool's own is an observation, with no cause given.
- \`closest\` (only without a match): how far the nearest stored set agreed, and on which feeds.

## Per-height routes (large)

Only for detail the height digest doesn't hold. A chat fetch tool can't read these: use the digest.

| URL | Returns | Size |
|---|---|---|
| ${base}/api/mining-notify?height=${h} | A JSON array of the templates received for a height, as stored, one stream per feed (\`&connections=all\` for every connection) | 0.1 to 6 MB |
| ${base}/api/analysis-data?height=${h} | \`results[0].mining_notifications[]\`: the same templates, one stream per feed, with decoded fields (coinbase outputs, tags, first transaction), and the block | 0.5 to 8 MB |
| ${stream} | Server-Sent Events: live templates and block events | endless |

- Templates at height h are the work for the block after the block at h − 1. A height stops changing two hours after its block; cache what you read at older heights.
- Ask for compressed responses (\`curl --compressed\`): they are about a tenth of these sizes.
- Who a template pays is in its coinbase. \`analysis-data\` decodes the outputs' addresses; name them with \`/api/pool-addresses\`, then the coinbase text against the pools' \`tags\` (methodology, "Who a template pays").
- Two templates carry the same transaction set when their \`merkle_branches\` are equal, exactly. Leave out templates with no branches: every feed sends that empty set right after a block.

## Bulk data: Parquet files for any range

For a question over many heights, several difficulty epochs or all history (blocks per pool across months, every fork by kind, template providers epoch by epoch), don't read the per-height routes one by one: query the published Parquet files, with code. The per-height tables have one file per difficulty epoch; \`fork_episodes\`, \`fork_episode_pools\`, \`stale_blocks\`, \`chain_reorgs\` and \`pools\` are one file each. Heights go up to the tip minus 6, refreshed daily.

- **Index:** ${DATASETS_URL}/index.json lists every table with its columns, and every file with its epoch, heights and rows. Build file URLs from it: ${DATASETS_URL}/ followed by a file's \`path\`.
- **Schema, every column, more examples:** ${DATASETS_DOC_URL}
- **Tables:** \`blocks\` (every block we stored, active and stale, with its pool, header facts and findings), \`fork_episodes\` and \`fork_episode_pools\` (every fork episode and the pools that built on it, as ${base}/forks shows them), \`stale_blocks\`, \`chain_reorgs\`, \`pools\`, the transaction-set counts per height (\`template_set_heights\`, \`template_set_feeds\`, \`template_set_pairs\`) and each epoch's template providers (\`provider_epochs\`, \`provider_nodes\`, \`providers\`, as ${base}/providers shows them).
- **Not there:** templates themselves, per-connection timing and the mempool. For those, use the per-height routes above.
- **A second domain.** The files are on ${DATASETS_HOST}, the site on ${host}: a client with an allowlist needs both, each as its own exact entry.
- **Read them as the methodology says:** a block's arrival time (\`seen_at\`) exists only from height 976,000, so never substitute the header time; older blocks carry no fork finding, so an empty \`findings\` list is not evidence of no fork (count forks from \`fork_episodes\`); a fork episode's \`height\` is the one its templates carried, which for \`other_chain\` is another chain's, so place episodes on Bitcoin's heights by \`tip_at_first + 1\`, as ${base}/forks does; fork kinds and template providers are the site's judgements (modelled or inferred), not observations.

DuckDB reads Parquet over HTTPS and fetches only what a query needs (\`pip install duckdb\`). Blocks per pool in each of the last six difficulty epochs, then every fork episode by kind, per epoch, over all history:

\`\`\`python
import duckdb, json, urllib.request

base = "${DATASETS_URL}"
with urllib.request.urlopen(f"{base}/index.json") as r:
    index = json.load(r)
files = sorted(index["tables"]["blocks"]["files"], key=lambda f: f["epoch"])[-6:]
blocks = [f"{base}/{f['path']}" for f in files]
duckdb.sql(f"""SELECT height // 2016 AS epoch, pool, count(*) AS blocks
                 FROM read_parquet({blocks}) WHERE active
                GROUP BY ALL ORDER BY epoch, blocks DESC""").show(max_rows=60)
duckdb.sql(f"""SELECT (coalesce(tip_at_first + 1, height)) // 2016 AS epoch, kind, count(*) AS episodes,
                      sum(templates) AS templates
                 FROM read_parquet('{base}/fork_episodes.parquet')
                GROUP BY ALL ORDER BY epoch, kind""").show(max_rows=200)
\`\`\`

The last epoch is the current one, still growing (\`complete: false\` in the index). Name epochs by their heights in the answer, with dates alongside. Cite the site's page for what you computed (${base}/forks, ${base}/providers, ${base}/height/<height>), then ${DATASETS_URL}/index.json with its \`exported_to_height\` and \`generated_at\`.

## Worked examples

### "Which pools might have a relationship?"

1. GET ${base}/llms/providers (or ${base}/api/template-providers/evidence?epoch=last and \`?epoch=current\`). A row with several feeds is one template provider serving them; the pool each feed's templates pay, and the sets two feeds both received, are observed. Quote the epoch, \`tip_height\` and \`generated_at\`, and treat the current epoch as provisional.
2. Lead with the strongest evidence: the pairs at or near 100% of the smaller feed's sets, and feeds whose templates pay another pool. Report a partial overlap below the bar as a count, not as a relationship. "Blocks counted for" a provider is a rule's attribution, not who built them: only a block's matches (step 4) are verified.
3. For since when, read ${base}/api/template-providers/evidence?epoch=<N> for earlier epochs (it lists every feed, blocks or not), or ${base}/api/template-providers?range=6e for blocks per provider across epochs. A group that is absent from an epoch had no blocks there, or its feed wasn't collected: say you can't tell which.
4. Check it against mined blocks, cheaply: read ${base}/api/block-template-matches?height=${h} for a pool's recent blocks. Matches on feeds other than the pool's own, and on which connection, are verified evidence of which feeds carried the block's set.
5. With a shell, check a few heights in that epoch with \`/api/mining-notify?height=…&connections=all\`: group templates by \`merkle_branches\` and count the sets each pair of feeds has in common. Report the counts and how many heights you read.
6. Say what it doesn't show: who runs a provider, which pool it belongs to, or why the feeds share it. The grouping is modelled from observed sets. A feed in a group of its own is not shown to be independent.

### "Tell me something interesting about the last block."

1. GET ${digestText} (or ${digestJson}; ${base}/llms/height/last is the tip whenever you read it). It names the block (height, hash, the pool that mined it) and when the digest was computed: quote them.
2. Lead with its departures. If it lists none, the true answer is that this was an ordinary height: say so, and don't promote a routine observation (the list at the end of the page) to a finding. Plain facts with their range over the heights before (the interval, the size, how long before the block its set first reached us) may follow, as observed.
3. For a departure you report, give the numbers it rests on, as the digest states them, and say it is modelled: a threshold we chose, against the 20 heights before.
4. Detail, when a departure needs it: ${base}/api/block-template-matches?height=${h} for the block's matching templates, by connection; ${base}/api/block-pool-first-seen?height=${next} (the block's height plus one) for when each feed switched to the block (count only \`reliable\` rows, remember the clock error, and that excluded feeds are missing above the tip); ${base}/api/forks?range=6e for an episode, after checking its \`tip_height\`.
5. Only if a departure needs it, and with a shell: ${base}/api/analysis-data?height=${h} for what each feed was handing out when the block was found.
6. Read the tip again before you answer. If a new block arrived, say which block your answer is about.

### "What share of blocks does each template provider have?" (a pie chart, a split)

1. GET ${base}/llms/providers: per template provider, the blocks counted for it in the last full epoch (2,016 blocks, final) and the current one so far (provisional). Those are the shares; quote the epoch, \`tip_height\` and \`generated_at\`.
2. For a picture, use the site's: ${base}/providers/opengraph-image (PNG: an epoch's providers with their block share and feeds) and link ${base}/providers. Draw your own only from values you read as written, never from a tool's summary of JSON.
3. Trailing windows (the last 144, 2,016 or 12,096 blocks) are only in ${base}/api/template-providers?range=6e (\`pies\`, each with \`from_height\` and \`to_height\`). If your tool can't give you that JSON as written, use the epochs from step 1 and say so.
4. "Blocks counted for" a provider is a rule's attribution, not who built them. Call a group "one template provider serving these feeds"; a feed alone in its row has a provider of its own *on our feeds*, which doesn't make the pool independent. Name "not on our feeds", "several providers", "unidentified" and miner-built blocks as their own slices.

### "Does Pool B build its own templates?"

1. GET ${base}/llms/providers and find the row with Pool B's feed. Alone in its row: a template provider of its own *on our feeds* (modelled). Not alone: one template provider serves it and the row's other feeds.
2. GET ${base}/api/template-providers/evidence?epoch=last and \`?epoch=current\` for every pair with that feed's nodes: the text page shows only the strongest overlaps. Report the shares as counts.
3. Find the pool's blocks in ${base}/api/blocks?n=144 (\`mining_pool\`), then read ${base}/api/block-template-matches?height=<height> for a few of them: which feeds carried each block's exact set (verified).
4. Say what it doesn't show: who runs the provider, endpoints we don't collect, and why sets are shared. Don't call the pool independent.

### "Show me templates that would have produced invalid blocks."

1. GET ${base}/llms/forks: every episode of invalid work, newest first, already told in sentences with its numbers, page and picture. Or, as JSON, ${base}/api/forks?view=strip: every row whose \`invalid\` is 1 is an episode of invalid work, newest first: work that could never make a valid block, whoever found the proof of work. Its kind says which: \`invalid_parent\` (templates on a parent that is not a valid block at all), \`invalid_coinbase\`, or a fork kind that also carries an invalid-coinbase finding (empty templates whose coinbase pays more than the block reward, or any template with a coinbase output below 0 or above 21 million BTC or outputs totalling above 21 million BTC). Methodology, "Forks". ${base}/forks lists the same under its "Invalid" filter.
2. For each episode you will tell, GET ${base}/llms/forks/<height>: feed by feed, what each was building on before, when it switched, how many templates it sent (and which had an invalid coinbase), and when and where it went next. As JSON, ${base}/api/forks?parent=<key> (\`key\` is the strip row's last column) has every template.
3. Write it as an article in the shape of "Writing the answer". The lead says how many episodes there were, over which heights, and names the most striking. Then a section for each of a few (the newest, the longest or most widespread, the largest overpayment or out-of-bounds coinbase), told as a story: what was sent, by which feeds, for how long, how it ended.
4. Figure 1, drawn from the "Chart data" table at the end of ${base}/llms/forks: every episode of invalid work on a block-height axis, one mark per episode, coloured by kind (a parent that is not a valid block, or an invalid coinbase), sized by how many feeds sent it; label the ones you tell. A second figure can compare the overpayments in BTC, or the feeds of one episode by templates sent. Under each, a caption and the episode's card ${base}/forks/<height>/opengraph-image as a link. ${base}/forks/<height> goes in the references.
5. Say what it doesn't show: why a pool sent the work, and whether a miner found a block on it (a block on it would have been rejected, so it never reaches the chain).

### "Show me the most recent fork."

1. GET ${base}/llms/forks (its recent forks table, newest first) or ${base}/api/forks?view=strip (its first row is the newest episode); check \`tip_height\`. \`height\` is the height of the templates built on the other parent, one above the rival blocks.
2. Link ${base}/forks/<height> with that height, and use its card, ${base}/forks/<height>/opengraph-image, as the picture.
3. GET ${base}/llms/forks/<height> for the episode feed by feed (as JSON: ${base}/api/forks?parent=<key>), and ${base}/api/height-digest?height=<height> for that height against the 20 before.
4. A stale block our node never had carries the time our first feed built on it, not an arrival time, or no time (\`first_seen\` null) when no feed of ours built on it: don't say which rival block was found first.

## Limits and manners

- One or two requests per second. Cache what you fetch.
- Past heights can be budgeted per client on the height digest (both forms), the per-height routes, \`block-pool-first-seen\` and \`block-template-matches\`. A digest costs one height, its baseline included. Over the budget the answer is \`429\` with \`Retry-After\` (seconds): wait that long. The tip (\`/llms/height/last\` included) and the two heights above it are always free, and so are the last heights you already asked about.
- For bulk reads, query the Parquet files ("Bulk data" above) rather than the API, height by height. For templates themselves, run your own instance: the collector, schema and example SQL are in the repository's README, "Running it for data analysis": ${REPO_URL}#running-it-for-data-analysis

## Check it, or correct it

The site is open source: ${REPO_URL}. The server stores and forwards the raw messages; decoding happens in the open, so anything shown can be checked against what the pool sent. If a number here is wrong, or you found something the data shows, open an issue: ${REPO_URL}/issues
`;
}

/** One section of the reference: a "## " heading outside a code fence, to the next one. */
export interface ReferenceSection { slug: string; title: string; text: string }

export const slugOf = (title: string) =>
  title.toLowerCase().replace(/<[^>]*>/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "section";

/** The reference split at its "## " headings (not inside a fenced block): the first is the introduction. */
export function referenceSections(text: string): ReferenceSection[] {
  const out: ReferenceSection[] = [];
  let fence = false;
  let cur: { title: string; lines: string[] } = { title: "Introduction", lines: [] };
  for (const line of text.split("\n")) {
    if (line.startsWith("```")) fence = !fence;
    if (!fence && line.startsWith("## ")) {
      out.push({ slug: slugOf(cur.title), title: cur.title, text: cur.lines.join("\n").trim() + "\n" });
      cur = { title: line.slice(3).trim(), lines: [line] };
    } else cur.lines.push(line);
  }
  out.push({ slug: slugOf(cur.title), title: cur.title, text: cur.lines.join("\n").trim() + "\n" });
  return out;
}

/**
 * The text of /llms.txt: the short guide, small enough that a fetch tool that summarises pages keeps it whole. What
 * the site is, the setup check, how to write the answer (the shape, a figure, references to the site's pages, digging
 * past the summary), the rules that keep it true, and where to start; everything else is in the reference
 * (agentReference), linked by section so a client can fetch only what it needs.
 */
export function agentGuide(opts: AgentGuideOptions): string {
  const base = opts.origin.replace(/\/+$/, "");
  const host = new URL(base).host;
  const hasTip = typeof opts.tipHeight === "number" && Number.isInteger(opts.tipHeight) && opts.tipHeight > 0;
  const digest = `${base}/llms/height/${hasTip ? opts.tipHeight : "last"}`;
  const sections = referenceSections(agentReference(opts)).filter(s => s.slug !== "introduction");
  const tip = hasTip ? `The active chain's tip was height ${thousands(opts.tipHeight as number)} when this was generated.` : `Read the tip from ${base}/api/blocks?n=1.`;
  return `# stratum.work: the guide for AI agents

> stratum.work records the block templates Bitcoin mining pools send their miners: each pool's proposal for the next block, exactly as received. Read this whole page before answering; it is short on purpose. ${tip}

## 1. Check your setup once

If you can run code, fetch ${base}/api/blocks?n=1 from it. **HTTP 200: full access.** Read the JSON routes as written, compute what the question needs, and don't stop at the questions this site foresees. For many heights, several epochs or all history, query the bulk data (Parquet, on a second domain): ${DATASETS_URL}/index.json, read with DuckDB as section 5's "Bulk data" shows. **A 403 from a proxy, an error, or no code tool: chat access.** Answer from the text pages under \`${base}/llms/\`; they state their numbers as written, so you can quote and chart them. When the question needs more than they hold, end your answer once with this line:

> ${setupLine(host)}

## 2. Write the answer as a short encyclopedia article

\`\`\`markdown
# <a title that answers the question>
<Lead: 2-4 sentences that answer it on their own, with block heights, dates and the one number that matters [1].>
## <Each example or theme, as a story>
<What happened, feed by feed: who switched first, who went back, who stayed, how it ended [2].>
<Figure 1: a chart you draw.>
*Figure 1. <What it shows, at which heights, where the numbers come from.> The site's picture: <its card link>.*
## Limits
<What the data can't tell, in 2-3 sentences.>
## References
1. <The site's page, e.g. ${base}/forks/<height>>: <what it shows>. Read at tip <height>, <date>.
\`\`\`

- **Every answer has at least one figure you draw** (an artifact, an inline SVG or your chart tool) from numbers you read as written: the JSON itself, or the numbers a /llms text page states; never from a tool's summary of JSON. Block heights on the horizontal axis for anything across heights; seconds for one episode. Many chat clients can't show the site's own images, so link them under the caption instead.
- **Dig past the summary.** For each example, read its detail page (a fork or invalid work: ${base}/llms/forks/<height>, feed by feed; a height: ${base}/llms/height/<height>) and tell the turning points. There is almost always more than the first table shows.
- **References point to the site's pages** a person can open (${base}/forks/<height>, ${base}/height/<height>, ${base}/providers, ${base}/forks); add a /llms page or API URL only after the page.
- **Plain words, not field names:** amounts in BTC, durations in seconds or minutes, positions as block heights with dates. Keep how you searched out of the article.

## 3. Rules that keep it true

1. **No data, no answer.** Every fact comes from this site. Give the tip's height and hash (${base}/api/blocks?n=1 or ${base}/llms/height/last). If you could read nothing, say so and link the page.
2. **The glossary's words.** A **feed** is our label for one pool endpoint; a **pool** is who a block or template pays; a **template provider** chooses the transactions, and several feeds can have one. Write "one template provider serves these feeds"; never "upstream", "resells", "uses another pool's templates", "colludes" or "owns", and never call a pool "independent". Glossary: ${DOCS_RAW_URL}/glossary.md
3. **Say what kind each statement is,** as a word in the sentence: observed (recorded as received), verified (by a commitment), inferred or modelled (a stated rule). Give no cause the data doesn't show.
4. **Compare with what is routine** (the heights before) before calling anything unusual; the height pages list what departs.
5. **Say what you could not determine,** and whether you read pages as written or through a summary.

## 4. Where to start

| Question | Text (any client) | JSON (full access) |
|---|---|---|
| One block or height | ${digest} | ${base}/api/height-digest?height=<height> |
| Forks, and work that could never make a valid block | ${base}/llms/forks | ${base}/api/forks?view=strip |
| One fork episode, feed by feed | ${base}/llms/forks/<height> | ${base}/api/forks?parent=<hash> |
| Which feeds share a template provider; providers' shares of blocks | ${base}/llms/providers | ${base}/api/template-providers?range=6e |
| A range of heights, several epochs, all forks (needs code) | (none) | ${DATASETS_URL}/index.json, then "Bulk data" below |
| Anything else | the reference below | the routes in its "Small routes" section |

## 5. The full reference, by section

Fetch only the section you need: a tool that summarises a long page drops its detail. All of it at once: ${base}/llms/guide/all (about ${Math.round(agentReference(opts).length / 1000)} KB).

${sections.map(s => `- ${s.title.replace(/\`/g, "")}: ${base}/llms/guide/${s.slug}`).join("\n")}

Found something new, or a number that looks wrong? Open an issue: ${REPO_URL}/issues
`;
}
