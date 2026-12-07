/**
 * /llms/height/<h>: the height digest (lib/heightDigest.ts) as text for AI agents, Markdown served as text/plain.
 * Some agents can't fetch the JSON routes at all and others read JSON through a tool that summarises it, so the same
 * facts are written out here in sentences and short tables. Pure: built from the digest and the site's origin only.
 *
 * Order is part of the message: what departs from the heights before comes first (or the statement that nothing
 * does), the block and the feeds follow, and the observations that are true of almost every block are listed last,
 * under a heading that says so. An agent that reads only the top must not come away with a routine fact as a finding.
 *
 * Words as in docs/glossary.md. A feed is never called a pool, and nothing here says who built or runs anything.
 */
import { DOCS_RAW_URL } from './agentGuide';
import { answerHeader } from './llmsAnswer';
import { KIND_TITLE } from './forksPath';
import {
  FACTOR, FLOOR_MS, MIN_BASE, RATE_MIN_MS, USUAL_SHARE,
  type Departure, type DigestFeed, type HeightDigest, type Stat,
} from './heightDigest';

/** Rows shown per table; the rest are counted in a line below it (the JSON has them). */
export const TEXT_MAX_FEEDS = 30;
export const TEXT_MAX_PAIRS = 10;
export const TEXT_MAX_DEPARTURES = 12;

const int = (n: number) => Math.round(n).toLocaleString('en-US');
const plural = (n: number, word: string, many = `${word}s`) => `${int(n)} ${n === 1 ? word : many}`;
const utc = (ms: number) => `${new Date(ms).toISOString().replace('T', ' ').slice(0, 19)} UTC`;
const dec = (x: number) => (Math.abs(x) >= 100 ? int(x) : Math.abs(x) >= 10 ? x.toFixed(1) : x.toFixed(2)).replace(/\.0+$|(\.\d*[1-9])0+$/, '$1');

/** A length of time: "0.42 s", "3.1 s", "41 s", "8 min 41 s", "2 h 5 min". */
export function span(ms: number): string {
  const a = Math.abs(ms), sign = ms < 0 ? '-' : '';
  if (a < 10_000) return `${sign}${dec(a / 1000)} s`;
  const s = Math.round(a / 1000);
  if (s < 90) return `${sign}${s} s`;
  if (s < 7200) return `${sign}${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`;
  const m = Math.round(s / 60);
  return `${sign}${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

function size(bytes: number): string {
  return bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(2)} MB` : `${int(bytes / 1000)} kB`;
}

const FINDING: Record<string, string> = {
  invalid_coinbase_no_merkle: 'an invalid coinbase: empty templates at this height whose coinbase paid more than the block subsidy',
  prev_hash_fork: 'templates at this height on more than one parent',
};
const FIT: Record<string, string> = { coinbase: 'fits', layout: 'layout only', merkle: 'set only' };
const list = (names: readonly string[], max = 8) =>
  names.length <= max ? names.join(', ') : `${names.slice(0, max).join(', ')} and ${int(names.length - max)} more`;
const MATCH_WORD = { verified: 'with a matching template', no_match: 'without one', empty_block: 'empty', unknown: 'not compared yet' } as const;

function departure(dp: Departure, d: HeightDigest, base: string, n: number): string {
  const before = `the ${n} heights before`;
  switch (dp.kind) {
    case 'finding': {
      const f = d.block?.findings.find(x => x.key === dp.key);
      const who = f?.pools?.length ? ` It lists templates from ${list(f.pools.map(p => `${p.pool} (${int(p.templates)})`))}.` : '';
      return `The block has a stored finding, \`${dp.key}\`: ${FINDING[dp.key] ?? 'a check on this block that did not pass'} (observed: checked against the stored templates when the block arrived).${who} Of the blocks of ${before}, ${int(dp.prev)} ${dp.prev === 1 ? 'has' : 'have'} a finding.`;
    }
    case 'empty_block':
      return `The block is an empty block: it has no transactions besides its coinbase (observed). Of the blocks of ${before}, ${int(dp.prev)} ${dp.prev === 1 ? 'was' : 'were'} empty.`;
    case 'block_size':
      return dp.what === 'transactions'
        ? `The block has ${plural(dp.value, 'transaction')} (observed); the blocks of ${before} had ${int(dp.min)} to ${int(dp.max)} (median ${int(dp.median)}).`
        : `The block is ${size(dp.value)} (observed); the blocks of ${before} were ${size(dp.min)} to ${size(dp.max)} (median ${size(dp.median)}).`;
    case 'fork': {
      const p = d.parents.find(x => x.hash === dp.parent);
      const what = dp.parent_kind === 'stale'
        ? `a stale block we recorded${p?.pool ? `, mined by ${p.pool}` : ''}`
        : 'a parent that is no block we know (it may be a block that lost a race before it reached our node, or no valid block: see the Forks section)';
      return `${plural(dp.feeds, 'feed')}${p?.names.length ? ` (${list(p.names)})` : ''} built ${plural(dp.templates, 'template')} on ${what}, not on the active chain's block at height ${int(d.height - 1)} (observed). Parent \`${dp.parent ?? 'not 32 bytes'}\`. A feed built on such a parent at ${int(dp.prev)} of ${before}.${d.links.forks ? ` Page: ${base}${d.links.forks}` : ''}`;
    }
    case 'feed_absent':
      return `No template from the ${dp.feed} feed at this height (observed); it sent templates at ${int(dp.prev)} of ${before}. A gap in our collection looks the same as a feed that sent nothing.`;
    case 'feed_new':
      return `The ${dp.feed} feed sent templates here and at none of ${before} (observed): a feed we began to collect, or one back after a gap.`;
    case 'first_template_late':
      return `The ${dp.feed} feed's first template arrived ${span(dp.value_ms)} after the earliest feed's (observed); at ${before} it was at most ${span(dp.max_ms)} (median ${span(dp.median_ms)}).`;
    case 'empty_long':
      return `The ${dp.feed} feed sent only empty templates for ${span(dp.value_ms)} (observed); at ${before} that lasted at most ${span(dp.max_ms)} (median ${span(dp.median_ms)}).`;
    case 'only_empty':
      return `The ${dp.feed} feed sent only empty templates at this height: ${int(dp.templates)}, none with transactions (observed). At ${before} it sent transaction sets.`;
    case 'rate':
      return `The ${dp.feed} feed sent ${dec(dp.value)} ${dp.what === 'sets' ? 'distinct transaction sets' : 'templates'} per minute (observed); at ${before} it sent ${dec(dp.min)} to ${dec(dp.max)} (median ${dec(dp.median)}).`;
    case 'pair_new':
      return `The ${dp.feeds[0]} and ${dp.feeds[1]} feeds received ${plural(dp.shared, 'identical transaction set')} (observed; the feed with fewer had ${int(dp.of)} sets). They had none in common at any of the ${int(dp.both)} heights before at which both sent sets. One height is not evidence of a template provider in common: that is judged per difficulty epoch.`;
    case 'pair_gone':
      return `The ${dp.feeds[0]} and ${dp.feeds[1]} feeds received no identical transaction set here (observed); they did at ${int(dp.prev[0])} of the ${int(dp.prev[1])} heights before at which both sent sets.`;
  }
}

const usual = (value: string, base: string | null) => (base === null ? value : `${value} (${base})`);
const orDash = <T,>(v: T | null, f: (v: T) => string) => (v === null ? '-' : f(v));

function feedRow(f: DigestFeed): string {
  const first = f.reliable ? usual(`+${span(f.first_ms)}`, f.base.first_ms === null ? null : `+${span(f.base.first_ms)}`) : 'n/a';
  const empty = f.empty_ms === null ? 'all of it' : f.empty_ms === 0 ? 'none' : span(f.empty_ms);
  const perMin = (now: number | null, before: number | null) => `${orDash(now, dec)}; ${orDash(before, dec)}`;
  return `| ${f.feed} | ${f.connections} | ${int(f.templates)} (${perMin(f.templates_per_min, f.base.templates_per_min)}) | ${int(f.sets)} (${perMin(f.sets_per_min, f.base.sets_per_min)}) | `
    + `${usual(empty, f.base.empty_ms === null ? '-' : f.base.empty_ms === 0 ? 'none' : span(f.base.empty_ms))} | ${first} |`;
}

/** "a median of 9 min 12 s (from 34 s to 41 min)" */
const spread = (s: Stat, f: (x: number) => string) => `a median of ${f(s.median)} (from ${f(s.min)} to ${f(s.max)})`;

export interface HeightDigestTextOptions {
  /** The site's origin, e.g. "https://stratum.work" (no trailing slash needed). */
  origin: string;
}

export function heightDigestText(d: HeightDigest, { origin }: HeightDigestTextOptions): string {
  const base = origin.replace(/\/+$/, '');
  const h = d.height, H = int(h);
  const b = d.baseline;
  const n = Math.max(0, b.to_height - b.from_height + 1);
  const before = n > 0 ? `the ${n} heights before` : 'the heights before';
  const out: string[] = [];
  const p = (...lines: string[]) => out.push(...lines);

  const tip = d.tip_height === null ? 'the tip could not be read' : `the active chain's tip was height ${int(d.tip_height)}`;
  const state = d.state === 'mined'
    ? (!d.block ? 'No block is stored at this height here.'
      : d.final ? 'Its receive window has closed: the template counts are final.'
        : 'Its block arrived less than two hours ago: templates for it can still arrive, so the counts can still grow a little.')
    : d.state === 'being_mined' ? 'No block has arrived at this height yet: it is being mined now, and every count below is so far.'
      : 'This height is above our tip: there is no block, and any templates below are work pools already hand out for it.';
  p(`# Block height ${H} on stratum.work`, '',
    answerHeader(base, 'for example each value at this height against the range of the heights before it', `The departures below are what is unusual here; the routine observations at the end are not findings.`), '',
    `> What stratum.work's stored templates and blocks say about height ${H}, next to the same numbers for ${before}. Computed ${utc(d.generated_at)}, when ${tip}. ${state}`, '',
    'Each statement is marked **observed** (recorded as received), **verified** (proven by a commitment), **inferred** (a stated rule applied to stored facts) or **modelled** (rests on an assumption or a threshold we chose). A **feed** is the templates we collect from one pool endpoint, under our label; a **pool** is who a block pays or names. A feed\'s label is not a claim that the pool built those templates.', '',
    `- This height on the site: ${base}${d.links.page}`,
    `- The same facts as JSON: ${base}/api/height-digest?height=${h}`,
    `- The height before: ${base}/llms/height/${h - 1}. The tip: ${base}/llms/height/last`,
    `- How to read this site's data: ${base}/llms.txt`, '');

  // --- what departs ---------------------------------------------------------------------------------------------------
  p(`## What departs from ${before} (modelled)`, '');
  if (b.heights < MIN_BASE) {
    p(`Only ${plural(b.heights, 'height')} of ${before} ${b.heights === 1 ? 'has' : 'have'} templates, fewer than the ${MIN_BASE} a comparison needs: nothing here is called usual or unusual. Report the facts below as they are.`);
  } else if (d.departures.length === 0) {
    p(`Nothing. By the checks listed under "How these numbers were made", height ${H} is an ordinary height. Say that; do not promote one of the routine observations at the end of this page to a finding.`);
  } else {
    p(`${plural(d.departures.length, 'value')} at this height ${d.departures.length === 1 ? 'lies' : 'lie'} outside what ${before} showed. The comparison is ours (the thresholds are under "How these numbers were made"); the numbers in it are as marked.`, '');
    // one line for all the feeds that are missing, and one for all that are new: a collector restart gives many
    const absent = d.departures.filter(x => x.kind === 'feed_absent'), added = d.departures.filter(x => x.kind === 'feed_new');
    const single = d.departures.filter(x => (x.kind !== 'feed_absent' || absent.length === 1) && (x.kind !== 'feed_new' || added.length === 1));
    for (const dp of single.slice(0, TEXT_MAX_DEPARTURES)) p(`- ${departure(dp, d, base, n)}`);
    if (absent.length > 1) p(`- No template at this height from ${plural(absent.length, 'feed')} that sent templates at most of ${before} (observed): ${list(absent.map(x => `${x.feed} (${int(x.prev)})`), 12)}. A gap in our collection looks the same as a feed that sent nothing.`);
    if (added.length > 1) p(`- ${plural(added.length, 'feed')} sent templates here and at none of ${before} (observed): ${list(added.map(x => x.feed), 12)}. Feeds we began to collect, or back after a gap.`);
    if (single.length > TEXT_MAX_DEPARTURES) p(`- ${int(single.length - TEXT_MAX_DEPARTURES)} more are in the JSON (\`departures\`).`);
  }
  p('');

  // --- the block ------------------------------------------------------------------------------------------------------
  p('## The block', '');
  const blk = d.block;
  const matchLine = `Of the blocks of ${before}: ${(['verified', 'no_match', 'empty_block', 'unknown'] as const).filter(k => b.match[k] > 0).map(k => `${int(b.match[k])} ${MATCH_WORD[k]}`).join(', ') || 'none stored'}.`
    + (b.match_lead_s ? ` Where one matched, its transaction set first reached us a median of ${span(b.match_lead_s.median * 1000)} before the block did.` : '');
  if (!blk) {
    p(d.state === 'mined' ? `- No block is stored at height ${H}.`
      : d.previous_block_seen_ms !== null ? `- No block yet. The block at height ${int(h - 1)} reached our node at ${utc(d.previous_block_seen_ms)} (observed), ${span(d.generated_at - d.previous_block_seen_ms)} before this page was computed.`
        : `- No block yet, and the block at height ${int(h - 1)} has no arrival time here.`);
    if (b.interval_s) p(`- The blocks of ${before} each arrived ${spread(b.interval_s, s => span(s * 1000))} after the one before. Block intervals vary widely by nature.`);
  } else {
    const how = blk.identified_by === 'address' ? 'its coinbase pays an address the public pool list gives that pool'
      : blk.identified_by === 'tag' ? 'its coinbase carries a tag the public pool list gives that pool' : 'its coinbase, against the public pool list';
    p(blk.pool ? `- Mined by **${blk.pool}** (inferred: ${how}; a pool's addresses and tags are its claim, not proof).`
      : '- The pool that mined it is not identified: its coinbase matches no address or tag on the public pool list.');
    if (blk.template_creator) p(`- The block names ${blk.template_creator} as the miner who built its template (a miner-built template; observed in its coinbase).`);
    p(`- Hash \`${blk.hash}\`.`);
    const interval = d.duration_ms !== null ? `, ${span(d.duration_ms)} after the block before it` : '';
    p(blk.seen_ms !== null && blk.seen_via !== 'reconcile' ? `- It reached our node at ${utc(blk.seen_ms)} (observed)${interval}.`
      : `- It has no arrival time: ${blk.seen_via === 'reconcile' ? 'our node did not announce it, and it was found later' : 'it was not seen live'}. Its header time, set by the miner and possibly minutes off, is ${utc(blk.time_ms)}.`);
    if (b.interval_s) p(`  The blocks of ${before} each arrived ${spread(b.interval_s, s => span(s * 1000))} after the one before. Block intervals vary widely by nature.`);
    if (blk.transactions !== null) {
      p(`- ${plural(blk.transactions, 'transaction')}${blk.size !== null ? `, ${size(blk.size)}` : ''} (observed).`
        + (b.transactions ? ` The blocks of ${before} had ${spread(b.transactions, int)} transactions${b.size ? `, and a median size of ${size(b.size.median)}` : ''}.` : ''));
    }
    p(blk.findings.length === 0 ? `- No finding is stored for this block. Of the blocks of ${before}, ${int(b.findings)} ${b.findings === 1 ? 'has' : 'have'} one.`
      : `- Stored findings: ${blk.findings.map(f => `\`${f.key}\``).join(', ')} (described above).`);
    const m = blk.match;
    if (m.state === 'verified') {
      p(`- Templates with exactly this block's transaction set reached us on ${plural(m.feeds.length, 'feed')} (verified: their merkle path equals the block's). Lead: how long before the block the first copy arrived (observed).`, '',
        '| Feed | Connections | Lead | Templates | Coinbase |', '|---|---|---|---|---|',
        ...m.feeds.map(f => `| ${f.feed} | ${f.connections.join(', ')} | ${f.lead_ms === null ? '-' : span(f.lead_ms)} | ${int(f.templates)} | ${f.coinbase ? FIT[f.coinbase] : '-'} |`), '',
        '  A matching set identifies the job\'s transactions, not who mined the block: feeds that build from the same mempool in the same way receive identical sets. Coinbase: whether the block\'s coinbase also fits that template\'s.');
    } else if (m.state === 'no_match') {
      p(`- No stored template carried this block's transaction set (verified against every transaction set stored at this height). That is routine: a pool we don't collect, a job sent to connections we don't hold, or one sent after the last we stored.`
        + (m.closest ? ` The closest stored sets agree with the block on its first ${plural(m.closest.transactions, 'transaction')} after the coinbase${m.closest.feeds.length ? ` (feeds: ${list(m.closest.feeds)})` : ''}; a similarity, not a match.` : ''));
    } else if (m.state === 'empty_block') {
      p('- The block has no transactions besides its coinbase, so no template can be matched to it: every empty template would "match".');
    } else {
      p('- The block\'s merkle path is not stored yet, so it has not been compared with the templates.');
    }
  }
  p(`- ${matchLine}`, '');

  // --- feeds ----------------------------------------------------------------------------------------------------------
  p('## Feeds (observed)', '');
  const active = d.parents.find(x => x.kind === 'active');
  const off = d.parents.filter(x => x.kind !== 'active');
  if (d.feeds.length === 0) {
    p(`No template is stored for height ${H}${d.state === 'mined' ? '' : ' yet'}.`);
  } else {
    p(`${plural(d.feeds.length, 'feed')} sent templates for height ${H}${d.state === 'mined' ? '' : ' so far'}`
      + (b.feeds ? `; ${before} had ${spread(b.feeds, dec)}.` : '.')
      + (d.previous_block_seen_ms === null ? ` The block at height ${int(h - 1)} has no arrival time here, so parents and per-minute rates are not compared.`
        : off.length === 0 && active ? ` All of them built on the active chain's block at height ${int(h - 1)}, which is the routine state.`
          : off.length > 0 ? ` ${plural(off.reduce((s, x) => s + x.feeds, 0), 'feed')} built on another parent (see Forks).` : ''), '',
      '| Feed | Connections | Templates (per min; usual) | Sets (per min; usual) | Only empty for (usual) | First template (usual) |',
      '|---|---|---|---|---|---|',
      ...d.feeds.slice(0, TEXT_MAX_FEEDS).map(feedRow), '');
    if (d.feeds.length > TEXT_MAX_FEEDS) p(`${int(d.feeds.length - TEXT_MAX_FEEDS)} more feeds are in the JSON.`, '');
    const started = d.feeds.filter(f => f.empty_ms === null || f.empty_ms > 0).length;
    p('- Connections: ours to that feed with a template here. Templates: exact copies on a feed\'s connections count once. Sets: distinct non-empty transaction sets. Per min: over the time between the two blocks. "usual": that feed\'s median over the heights before.',
      `- Only empty for: from the feed's first template, if empty, to its first with transactions. ${int(started)} of ${plural(d.feeds.length, 'feed')} began with an empty template here`
        + (b.empty_start_feeds ? `; at ${before} a median of ${dec(b.empty_start_feeds.median)} did.` : '.') + ' That is routine.',
      '- First template: after the earliest feed\'s, by when the bytes reached our collectors: not adjusted for network delay, and clocks on different machines differ by up to about 36 ms, so small differences are not an order. "n/a": no template from that feed at the height before, so its first here need not be its first for this height.');
  }
  if (d.absent_feeds.length > 0) {
    p(`- No template here${d.state === 'mined' ? '' : ' yet'} from: ${list(d.absent_feeds.map(a => `${a.feed} (at ${int(a.prev)} of the ${b.heights} heights before with templates)`), 10)}.`);
  }
  p('');

  // --- identical sets -------------------------------------------------------------------------------------------------
  p('## Feeds with identical transaction sets (observed)', '');
  const pairs = d.pairs.length + d.pairs_omitted;
  if (pairs === 0) {
    p('No two feeds received an identical non-empty transaction set at this height.');
  } else {
    p(`${plural(pairs, 'pair')} of feeds received at least one identical non-empty transaction set at this height, counted over every connection of each feed.`, '',
      '| Feeds | Identical sets | Sets of the feed with fewer | Before: heights with one in common / heights both sent sets |', '|---|---|---|---|',
      ...d.pairs.slice(0, TEXT_MAX_PAIRS).map(x => `| ${x.feeds[0]}, ${x.feeds[1]} | ${int(x.shared)} | ${int(x.of)} | ${int(x.prev[0])} / ${int(x.prev[1])} |`), '');
    if (pairs > TEXT_MAX_PAIRS) p(`${plural(pairs - TEXT_MAX_PAIRS, 'more pair')} with fewer identical sets: see \`pairs\` in the JSON.`, '');
  }
  p(`Identical sets across feeds are what a template provider in common looks like, but that is judged per difficulty epoch (2,016 blocks), never from one height: ${base}/api/template-providers?range=6e. They say nothing about who runs a pool or a template provider.`, '');

  // --- forks ----------------------------------------------------------------------------------------------------------
  p('## Forks', '');
  if (off.length === 0 && d.previous_block_seen_ms !== null && d.feeds.length > 0) {
    p(`- No feed built on a parent other than the active chain's block at height ${int(h - 1)} (observed). At ${int(b.forks)} of ${before} a feed did.`);
  }
  for (const x of off) {
    p(`- Parent \`${x.hash ?? 'not 32 bytes'}\`: ${x.kind === 'stale' ? `a stale block we recorded${x.pool ? `, mined by ${x.pool}` : ''}` : 'no block we know'}; ${plural(x.templates, 'template')} from ${list(x.names)} (observed).`);
  }
  if (d.forks === null) {
    p('- The Forks summary could not be read, so no episode is listed here.');
  } else {
    for (const e of d.forks.episodes) {
      p(`- Episode: **${KIND_TITLE[e.kind]}** (${e.kind === 'stale' ? 'the parent is a recorded stale block' : e.kind === 'invalid_coinbase' ? 'a stored finding' : 'kind inferred from the parent\'s proof of work and the templates on it'}), ${plural(e.templates, 'template')}${e.feeds.length ? ` from ${list(e.feeds)}` : ''}${e.kind === 'invalid_coinbase' ? '' : ` over ${span(e.duration_ms)}`}. Page: ${base}${e.link}`);
    }
    if (d.forks.tip_height !== null && d.forks.tip_height < h) {
      p(`- The Forks summary was computed when the tip was height ${int(d.forks.tip_height)}, before this height: it cannot list an episode here yet. That is not "none found".`);
    } else if (d.forks.episodes.length === 0) {
      p(`- The Forks summary has no episode at this height${d.forks.tip_height !== null ? ` (computed at tip ${int(d.forks.tip_height)})` : ''}.`);
    }
  }
  p('');

  // --- routine --------------------------------------------------------------------------------------------------------
  p('## Routine at almost every height: not findings', '',
    'These are true of nearly every block. Do not report one as something found at this height; if you mention one, say it is routine.', '',
    '- Several feeds\' templates start with the same first transaction. It is usually the best-paying one in the mempool; only equal merkle branches show identical sets.',
    '- Feeds have different merkle branches. Different template providers build different sets from the same mempool.',
    '- Feeds send empty templates in the first seconds after a block. The usual reading (inferred, not measured) is that the pool mines on the new block before it has validated it.',
    '- Several feeds change their template at the same moment. Many restart their refresh timer at each new block, so they line up.',
    '- A block has no matching stored template: a pool we don\'t collect, or work sent to connections we don\'t hold.',
    '- Every feed builds on the same parent. A different parent is a fork.', '');

  // --- method ---------------------------------------------------------------------------------------------------------
  p('## How these numbers were made', '',
    `- Templates for height ${H} are work for the block after height ${int(h - 1)}: those received between the two blocks reaching our node (2 hours wider each side), on every connection of a feed.`,
    `- The baseline is heights ${int(b.from_height)} to ${int(b.to_height)}, counted the same way (${int(b.heights)} with templates, ${int(b.blocks)} with a block).`,
    `- A departure (modelled) is a value more than ${FACTOR} times the highest of at least ${MIN_BASE} heights before, or under 1/${FACTOR} of the lowest. A late first template or a long empty start must also exceed the highest by ${span(FLOOR_MS)}; per-minute rates are compared only at a mined height of ${span(RATE_MIN_MS)} or more; a feed is "usually there" at ${Math.round(USUAL_SHARE * 100)}% of the heights. Always listed: a stored finding, an empty block, a feed on another parent.`,
    '- A pool excluded from the live site has its feed left out of a height above the tip, and of the baseline it is compared with.',
    `- Words: ${DOCS_RAW_URL}/glossary.md. Methods: ${DOCS_RAW_URL}/methodology.md ("Which templates belong to a height", "Blocks", "Forks", "Height digest").`,
    `- Quote this page with its URL, the tip height and the time it was computed.`);
  return `${out.join('\n')}\n`;
}

/** The page for a height the digest can't be made for: historical data is off. */
export function heightDigestUnavailableText(origin: string): string {
  const base = origin.replace(/\/+$/, '');
  return `# stratum.work\n\nThis deployment serves no stored history, so it has no digest of a block height. How to read this site's data: ${base}/llms.txt\n`;
}
