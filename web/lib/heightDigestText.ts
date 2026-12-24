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
  FACTOR, FLOOR_MS, MIN_BASE, PAIR_GONE_USUAL_SHARE, RATE_MIN_MS, USUAL_SHARE,
  type DigestFeed, type HeightDigest, type Stat,
} from './heightDigest';
import { blockArrivalMs } from './blockArrival';
import { FIT, MATCH_WORD, dec, departure, int, list, plural, size, span, utc } from './heightDigestWords';

export { departure, span };

/** Target ceiling (UTF-8 bytes) so a fetch tool that truncates around 10 KB still reaches Routine and Method. */
export const TEXT_MAX_BYTES = 10_000;
/** Default rows shown per table; trimmed deterministically if needed to stay under TEXT_MAX_BYTES (the JSON has them). */
export const TEXT_MAX_FEEDS = 35;
export const TEXT_MAX_PAIRS = 8;
export const TEXT_MAX_DEPARTURES = 12;

const utf8 = new TextEncoder();
const byteLen = (s: string) => utf8.encode(s).length;

const usual = (value: string, base: string | null) => (base === null ? value : `${value} (${base})`);
const orDash = <T,>(v: T | null, f: (v: T) => string) => (v === null ? '-' : f(v));

/** Compact duration for table cells: "0.42s", "3.1s", "41s", "8m41s", "10m", "2h5m". */
function shortSpan(ms: number): string {
  return span(ms).replace(/ min /g, 'm').replace(/ min$/, 'm').replace(/ h /g, 'h').replace(/ h$/, 'h').replace(/ s$/, 's');
}

function feedRow(f: DigestFeed): string {
  const first = f.reliable && f.first_ms !== null
    ? usual(`+${shortSpan(f.first_ms)}`, f.base.first_ms === null ? null : `+${shortSpan(f.base.first_ms)}`)
    : 'n/a';
  const empty = f.empty_ms === null ? 'all' : f.empty_ms === 0 ? 'none' : shortSpan(f.empty_ms);
  const bEmpty = f.base.empty_ms === null ? '-' : f.base.empty_ms === 0 ? 'none' : shortSpan(f.base.empty_ms);
  const setsRate = `${orDash(f.sets_per_min, dec)}; ${orDash(f.base.sets_per_min, dec)}`;
  return `| ${f.feed} | ${int(f.templates)}/${int(f.sets)} (${setsRate}) | ${usual(empty, bEmpty)} | ${first} |`;
}

/** "a median of 9 min 12 s (from 34 s to 41 min)" */
const spread = (s: Stat, f: (x: number) => string) => `a median of ${f(s.median)} (from ${f(s.min)} to ${f(s.max)})`;

/**
 * Feeds with something notable at this height, split into primary (findings, forks, block matches, per-feed
 * departures) and secondary (pair departures only) so high-signal feeds stay in the table when trimmed.
 */
function notableFeedTiers(d: HeightDigest): { primary: Set<string>; secondary: Set<string> } {
  const primary = new Set<string>();
  const secondary = new Set<string>();
  for (const dp of d.departures) {
    if ('feed' in dp) primary.add(dp.feed);
    else if (dp.kind === 'pair_new' || dp.kind === 'pair_gone') { secondary.add(dp.feeds[0]); secondary.add(dp.feeds[1]); }
  }
  for (const f of d.block?.findings ?? []) {
    for (const p of f.pools ?? []) primary.add(p.pool);
  }
  for (const m of d.block?.match.feeds ?? []) primary.add(m.feed);
  for (const p of d.parents) {
    if (p.kind !== 'active') for (const name of p.names) primary.add(name);
  }
  for (const e of d.forks?.episodes ?? []) {
    for (const name of e.feeds) primary.add(name);
  }
  return { primary, secondary };
}

/** Select up to `max` feeds (primary notable, then secondary notable, then earliest), preserving original order. */
function selectFeeds(feeds: readonly DigestFeed[], max: number, notable: { primary: ReadonlySet<string>; secondary: ReadonlySet<string> }): DigestFeed[] {
  if (feeds.length <= max) return [...feeds];
  if (max <= 0) return [];
  const picked = new Set<number>();
  for (let i = 0; i < feeds.length && picked.size < max; i++) {
    if (notable.primary.has(feeds[i].feed)) picked.add(i);
  }
  for (let i = 0; i < feeds.length && picked.size < max; i++) {
    if (notable.secondary.has(feeds[i].feed)) picked.add(i);
  }
  for (let i = 0; i < feeds.length && picked.size < max; i++) {
    picked.add(i);
  }
  return [...picked].sort((a, b) => a - b).map(i => feeds[i]);
}

interface TextLimits {
  maxFeeds: number;
  maxPairs: number;
  maxDepartures: number;
  maxMatchFeeds: number;
  maxFindings: number;
  maxForkParents: number;
  maxForkEpisodes: number;
  maxListItems: number;
}

export interface HeightDigestTextOptions {
  /** The site's origin, e.g. "https://stratum.work" (no trailing slash needed). */
  origin: string;
}

function renderDigestParts(d: HeightDigest, base: string, limits: TextLimits, notable: { primary: ReadonlySet<string>; secondary: ReadonlySet<string> }): { head: string; tail: string } {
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
    // one line each when many feeds are missing/new or many pairs change: a collector restart or provider shift gives many
    const absent = d.departures.filter(x => x.kind === 'feed_absent');
    const added = d.departures.filter(x => x.kind === 'feed_new');
    const pairNew = d.departures.filter(x => x.kind === 'pair_new');
    const pairGone = d.departures.filter(x => x.kind === 'pair_gone');
    const single = d.departures.filter(x =>
      (x.kind !== 'feed_absent' || absent.length === 1)
      && (x.kind !== 'feed_new' || added.length === 1)
      && (x.kind !== 'pair_new' || pairNew.length === 1)
      && (x.kind !== 'pair_gone' || pairGone.length === 1));
    for (const dp of single.slice(0, limits.maxDepartures)) p(`- ${departure(dp, d, base, n)}`);
    if (absent.length > 1) p(`- No template at this height from ${plural(absent.length, 'feed')} that sent templates at most of ${before} (observed): ${list(absent.map(x => `${x.feed} (${int(x.prev)})`), limits.maxListItems)}. A gap in our collection looks the same as a feed that sent nothing.`);
    if (added.length > 1) p(`- ${plural(added.length, 'feed')} sent templates here and at none of ${before} (observed): ${list(added.map(x => x.feed), limits.maxListItems)}. Feeds we began to collect, or back after a gap.`);
    if (pairNew.length > 1) p(`- ${plural(pairNew.length, 'pair')} of feeds received identical transaction sets here after none at ${before} when both sent sets (observed): ${list(pairNew.map(x => `${x.feeds[0]}/${x.feeds[1]} (${int(x.shared)}/${int(x.of)})`), limits.maxListItems)}. One height is not evidence of a template provider in common: that is judged per difficulty epoch.`);
    if (pairGone.length > 1) p(`- ${plural(pairGone.length, 'pair')} of feeds received no identical transaction set here though they usually did at ${before} (observed): ${list(pairGone.map(x => `${x.feeds[0]}/${x.feeds[1]} (${int(x.prev[0])}/${int(x.prev[1])})`), limits.maxListItems)}.`);
    if (single.length > limits.maxDepartures) {
      const rest = single.length - limits.maxDepartures;
      const shownAny = limits.maxDepartures > 0 || absent.length > 1 || added.length > 1 || pairNew.length > 1 || pairGone.length > 1;
      p(`- ${int(rest)} ${shownAny ? 'more ' : ''}${rest === 1 ? 'is' : 'are'} in the JSON (\`departures\`).`);
    }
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
    p(blockArrivalMs(blk) !== null ? `- It reached our node at ${utc(blk.seen_ms!)} (observed)${interval}.`
      : `- It has no arrival time: ${blk.seen_via === 'reconcile' ? 'our node did not announce it, and it was found later' : 'it was not seen live'}. Its header time, set by the miner and possibly minutes off, is ${utc(blk.time_ms)}.`);
    if (b.interval_s) p(`  The blocks of ${before} each arrived ${spread(b.interval_s, s => span(s * 1000))} after the one before. Block intervals vary widely by nature.`);
    if (blk.transactions !== null) {
      p(`- ${plural(blk.transactions, 'transaction')}${blk.size !== null ? `, ${size(blk.size)}` : ''} (observed).`
        + (b.transactions ? ` The blocks of ${before} had ${spread(b.transactions, int)} transactions${b.size ? `, and a median size of ${size(b.size.median)}` : ''}.` : ''));
    }
    if (blk.findings.length === 0) {
      p(`- No finding is stored for this block. Of the blocks of ${before}, ${int(b.findings)} ${b.findings === 1 ? 'has' : 'have'} one.`);
    } else {
      const shownFindings = blk.findings.slice(0, limits.maxFindings);
      const restFindings = blk.findings.length - shownFindings.length;
      if (shownFindings.length > 0) {
        p(`- Stored findings: ${shownFindings.map(f => `\`${f.key}\``).join(', ')}${restFindings > 0 ? `, and ${plural(restFindings, 'more finding')} (see \`block.findings\` in the JSON)` : ' (described above)'}.`);
      } else {
        p(`- Stored findings: ${plural(blk.findings.length, 'finding')} (see \`block.findings\` in the JSON).`);
      }
    }
    const m = blk.match;
    if (m.state === 'verified') {
      const shownMatches = m.feeds.slice(0, limits.maxMatchFeeds);
      if (shownMatches.length > 0) {
        p(`- Templates with exactly this block's transaction set reached us on ${plural(m.feeds.length, 'feed')} (verified: their merkle path equals the block's). Lead: how long before the block the first copy arrived (observed).`, '',
          '| Feed | Connections | Lead | Templates | Coinbase |', '|---|---|---|---|---|',
          ...shownMatches.map(f => `| ${f.feed} | ${f.connections.join(', ')} | ${f.lead_ms === null ? '-' : span(f.lead_ms)} | ${int(f.templates)} | ${f.coinbase ? FIT[f.coinbase] : '-'} |`), '');
        if (m.feeds.length > shownMatches.length) {
          p(`  ${plural(m.feeds.length - shownMatches.length, 'more feed')} in the JSON (\`block.match.feeds\`).`, '');
        }
        p('  A matching set identifies the job\'s transactions, not who mined the block: feeds that build from the same mempool in the same way receive identical sets. Coinbase: whether the block\'s coinbase also fits that template\'s.');
      } else {
        p(`- Templates with exactly this block's transaction set reached us on ${plural(m.feeds.length, 'feed')} (verified: their merkle path equals the block's): see \`block.match.feeds\` in the JSON. A matching set identifies the job's transactions, not who mined the block.`);
      }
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
          : off.length > 0 ? ` ${plural(off.reduce((s, x) => s + x.feeds, 0), 'feed')} built on another parent (see Forks).` : ''));
    const shownFeeds = selectFeeds(d.feeds, limits.maxFeeds, notable);
    if (shownFeeds.length > 0) {
      p('', '| Feed | Tpl/Sets (sets/m; usual) | Empty (usual) | First (usual) |', '|---|---|---|---|',
        ...shownFeeds.map(feedRow), '');
      if (d.feeds.length > shownFeeds.length) {
        p(`${plural(d.feeds.length - shownFeeds.length, 'more feed')} in the JSON (\`feeds\`).`, '');
      }
    } else {
      p('', `All ${plural(d.feeds.length, 'feed')} are in the JSON (\`feeds\`).`, '');
    }
    const started = d.feeds.filter(f => f.empty_ms === null || f.empty_ms > 0).length;
    p('- Tpl/Sets: exact copies across a feed\'s connections count once; distinct non-empty sets; sets/m over the block interval; "usual" is that feed\'s median over the heights before.',
      `- Empty: from the feed's first template, if empty, to its first with transactions (\`none\`: started non-empty; \`all\`: no non-empty set). ${int(started)} of ${plural(d.feeds.length, 'feed')} began with an empty template here`
        + (b.empty_start_feeds ? `; at ${before} a median of ${dec(b.empty_start_feeds.median)} did.` : '.') + ' That is routine.',
      '- First: after the earliest feed\'s, by collector receive time (not adjusted for network delay; combined clock bound ~13–16 ms steady state, up to ~77 ms during rare steps, so small differences are not an order; `n/a`: absent at height - 1).');
  }
  if (d.absent_feeds.length > 0) {
    p(`- No template here${d.state === 'mined' ? '' : ' yet'} from: ${list(d.absent_feeds.map(a => `${a.feed} (at ${int(a.prev)} of the ${b.heights} heights before with templates)`), limits.maxListItems)}.`);
  }
  p('');

  // --- identical sets -------------------------------------------------------------------------------------------------
  p('## Feeds with identical transaction sets (observed)', '');
  const pairs = d.pairs.length + d.pairs_omitted;
  if (pairs === 0) {
    p('No two feeds received an identical non-empty transaction set at this height.');
  } else if (limits.maxPairs === 0) {
    p(`${plural(pairs, 'pair')} of feeds received at least one identical non-empty transaction set at this height, counted over every connection of each feed: see \`pairs\` in the JSON.`, '');
  } else {
    const shownPairs = d.pairs.slice(0, limits.maxPairs);
    p(`${plural(pairs, 'pair')} of feeds received at least one identical non-empty transaction set at this height, counted over every connection of each feed.`, '',
      '| Feeds | Shared | Of | Before (shared/both) |', '|---|---|---|---|',
      ...shownPairs.map(x => `| ${x.feeds[0]}, ${x.feeds[1]} | ${int(x.shared)} | ${int(x.of)} | ${int(x.prev[0])} / ${int(x.prev[1])} |`), '');
    if (pairs > shownPairs.length) p(`${plural(pairs - shownPairs.length, 'more pair')} with fewer identical sets: see \`pairs\` in the JSON.`, '');
    p('Shared: identical sets here; Of: sets of the feed with fewer; Before: heights with one in common / heights both sent sets.', '');
  }
  p(`Identical sets across feeds are what a template provider in common looks like, but that is judged per difficulty epoch (2,016 blocks), never from one height: ${base}/api/template-providers?range=6e. They say nothing about who runs a pool or a template provider.`, '');

  // --- forks ----------------------------------------------------------------------------------------------------------
  p('## Forks', '');
  if (off.length === 0 && d.previous_block_seen_ms !== null && d.feeds.length > 0) {
    p(`- No feed built on a parent other than the active chain's block at height ${int(h - 1)} (observed). At ${int(b.forks)} of ${before} a feed did.`);
  }
  const shownOff = off.slice(0, limits.maxForkParents);
  const forkListMax = Math.min(8, limits.maxListItems);
  for (const x of shownOff) {
    p(`- Parent \`${x.hash ?? 'not 32 bytes'}\`: ${x.kind === 'stale' ? `a stale block we recorded${x.pool ? `, mined by ${x.pool}` : ''}` : 'no block we know'}; ${plural(x.templates, 'template')} from ${list(x.names, forkListMax)} (observed).`);
  }
  if (off.length > shownOff.length) {
    const rest = off.length - shownOff.length;
    p(`- ${plural(rest, shownOff.length > 0 ? 'more non-active parent' : 'non-active parent')}: see \`parents\` in the JSON.`);
  }
  if (d.forks === null) {
    p('- The Forks summary could not be read, so no episode is listed here.');
  } else {
    const shownEpisodes = d.forks.episodes.slice(0, limits.maxForkEpisodes);
    for (const e of shownEpisodes) {
      p(`- Episode: **${KIND_TITLE[e.kind]}** (${e.kind === 'stale' ? 'the parent is a recorded stale block' : e.kind === 'invalid_coinbase' ? 'a stored finding' : 'kind inferred from the parent\'s proof of work and the templates on it'}), ${plural(e.templates, 'template')}${e.feeds.length ? ` from ${list(e.feeds, forkListMax)}` : ''}${e.kind === 'invalid_coinbase' ? '' : e.duration_ms === null ? ' (VPN connections only: no time)' : ` over ${span(e.duration_ms)}`}. Page: ${base}${e.link}`);
    }
    if (d.forks.episodes.length > shownEpisodes.length) {
      const rest = d.forks.episodes.length - shownEpisodes.length;
      p(`- ${plural(rest, shownEpisodes.length > 0 ? 'more fork episode' : 'fork episode')}: see \`forks\` in the JSON.`);
    }
    if (d.forks.tip_height !== null && d.forks.tip_height < h) {
      p(`- The Forks summary was computed when the tip was height ${int(d.forks.tip_height)}, before this height: it cannot list an episode here yet. That is not "none found".`);
    } else if (d.forks.episodes.length === 0) {
      p(`- The Forks summary has no episode at this height${d.forks.tip_height !== null ? ` (computed at tip ${int(d.forks.tip_height)})` : ''}.`);
    }
  }
  const tailLines = [
    // --- routine ------------------------------------------------------------------------------------------------------
    '## Routine at almost every height: not findings', '',
    'These are true of nearly every block. Do not report one as something found at this height; if you mention one, say it is routine.', '',
    '- Several feeds\' templates start with the same first transaction. It is usually the best-paying one in the mempool; only equal merkle branches show identical sets.',
    '- Feeds have different merkle branches. Different template providers build different sets from the same mempool.',
    '- Feeds send empty templates in the first seconds after a block. The usual reading (inferred, not measured) is that the pool mines on the new block before it has validated it.',
    '- Several feeds change their template at the same moment. Many restart their refresh timer at each new block, so they line up.',
    '- A block has no matching stored template: a pool we don\'t collect, or work sent to connections we don\'t hold.',
    '- Every feed builds on the same parent. A different parent is a fork.', '',
    // --- method -------------------------------------------------------------------------------------------------------
    '## How these numbers were made', '',
    `- Templates for height ${H} are work for the block after height ${int(h - 1)}: those received between the two blocks reaching our node (2 hours wider each side), on every connection of a feed.`,
    `- The baseline is heights ${int(b.from_height)} to ${int(b.to_height)}, counted the same way (${int(b.heights)} with templates, ${int(b.blocks)} with a block).`,
    `- A departure (modelled) is a value more than ${FACTOR} times the highest of at least ${MIN_BASE} heights before, or under 1/${FACTOR} of the lowest. A late first template or a long empty start must also exceed the highest by ${span(FLOOR_MS)}; per-minute rates are compared only at a mined height of ${span(RATE_MIN_MS)} or more; a feed is "usually there" at ${Math.round(USUAL_SHARE * 100)}% of the heights, and a pair's identical sets at ${Math.round(PAIR_GONE_USUAL_SHARE * 100)}% of the heights where both sent sets. Always listed: a stored finding, an empty block, a feed on another parent, or a feed changing its coinbase tag, payout outputs, or block version mid-height on one connection.`,
    '- A pool excluded from the live site has its feed left out of a height above the tip, and of the baseline it is compared with.',
    `- Words: ${DOCS_RAW_URL}/glossary.md. Methods: ${DOCS_RAW_URL}/methodology.md ("Which templates belong to a height", "Blocks", "Forks", "Height digest").`,
    `- Quote this page with its URL, the tip height and the time it was computed.`,
  ];
  return { head: out.join('\n'), tail: `\n\n${tailLines.join('\n')}\n` };
}

/**
 * Largest integer in [lo, hi] whose render stays strictly under TEXT_MAX_BYTES, or null if even lo does not.
 * Callers must pass hi <= count - 1 (never count): dropping the first row adds an omission notice, so byte length
 * is only guaranteed monotonic within [0, count - 1] where that notice is already present.
 */
function maxFitting(lo: number, hi: number, render: (k: number) => string): { k: number; text: string } | null {
  if (hi < lo) return null;
  let best: { k: number; text: string } | null = null;
  let l = lo, r = hi;
  while (l <= r) {
    const mid = (l + r) >> 1;
    const text = render(mid);
    if (byteLen(text) < TEXT_MAX_BYTES) {
      best = { k: mid, text };
      l = mid + 1;
    } else {
      r = mid - 1;
    }
  }
  return best;
}

/** Longest prefix of `s` fitting within `maxBytes` UTF-8 bytes without splitting a Unicode code point. */
function sliceUtf8(s: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (byteLen(s) <= maxBytes) return s;
  let bytes = 0;
  let end = 0;
  for (const ch of s) {
    const n = byteLen(ch);
    if (bytes + n > maxBytes) break;
    bytes += n;
    end += ch.length;
  }
  return s.slice(0, end);
}

const TRUNCATION_NOTE = '\n\n... (truncated to stay under 10 KB; see the JSON for the full digest)';

/**
 * Last-resort UTF-8-safe byte clamp when even fully trimmed structural sections exceed TEXT_MAX_BYTES
 * (for example, an adversarial single field). Uses the structural head/tail split directly so injected
 * heading text inside head fields can never spoof the Routine/Method boundary.
 */
function clampToMaxBytes({ head, tail }: { head: string; tail: string }): string {
  const full = `${head}${tail}`;
  if (byteLen(full) < TEXT_MAX_BYTES) return full;
  const maxAllowed = TEXT_MAX_BYTES - 1;
  const headBudget = maxAllowed - byteLen(TRUNCATION_NOTE) - byteLen(tail);
  if (headBudget >= 0) {
    const cut = sliceUtf8(head, headBudget);
    const nl = cut.lastIndexOf('\n');
    const cleanHead = nl > 0 ? cut.slice(0, nl) : cut;
    return `${cleanHead}${TRUNCATION_NOTE}${tail}`;
  }
  const cut = sliceUtf8(full, maxAllowed - 1);
  const nl = cut.lastIndexOf('\n');
  return `${nl > 0 ? cut.slice(0, nl) : cut}\n`;
}

export function heightDigestText(d: HeightDigest, { origin }: HeightDigestTextOptions): string {
  const base = origin.replace(/\/+$/, '');
  const notable = notableFeedTiers(d);
  const absentCount = d.departures.filter(x => x.kind === 'feed_absent').length;
  const addedCount = d.departures.filter(x => x.kind === 'feed_new').length;
  const pairNewCount = d.departures.filter(x => x.kind === 'pair_new').length;
  const pairGoneCount = d.departures.filter(x => x.kind === 'pair_gone').length;
  const singleCount = d.departures.filter(x =>
    (x.kind !== 'feed_absent' || absentCount === 1)
    && (x.kind !== 'feed_new' || addedCount === 1)
    && (x.kind !== 'pair_new' || pairNewCount === 1)
    && (x.kind !== 'pair_gone' || pairGoneCount === 1)).length;
  const offCount = d.parents.filter(x => x.kind !== 'active').length;

  const limits: TextLimits = {
    maxFeeds: Math.min(d.feeds.length, TEXT_MAX_FEEDS),
    maxPairs: Math.min(d.pairs.length, TEXT_MAX_PAIRS),
    maxDepartures: Math.min(singleCount, TEXT_MAX_DEPARTURES),
    maxMatchFeeds: d.block?.match.feeds.length ?? 0,
    maxFindings: d.block?.findings.length ?? 0,
    maxForkParents: offCount,
    maxForkEpisodes: d.forks?.episodes.length ?? 0,
    maxListItems: 12,
  };
  const renderParts = (l: TextLimits) => renderDigestParts(d, base, l, notable);
  const render = (l: TextLimits) => { const { head, tail } = renderParts(l); return `${head}${tail}`; };

  const initial = render(limits);
  if (byteLen(initial) < TEXT_MAX_BYTES) return initial;

  // Deterministic budget trimming: preserve header, critical departures, block, forks, routine and method intact;
  // trim lower-priority tables first and keep explicit omission counts.
  const trim = (key: keyof TextLimits, floor: number): string | null => {
    if (limits[key] <= floor) return null;
    const fit = maxFitting(floor, limits[key] - 1, k => render({ ...limits, [key]: k }));
    if (fit) return fit.text;
    limits[key] = floor;
    return null;
  };

  for (const [key, floor] of [
    ['maxPairs', 3],
    ['maxFeeds', 0],
    ['maxPairs', 0],
    ['maxMatchFeeds', 0],
    ['maxListItems', 3],
    // Trim oversized findings/fork lists down to a floor before dropping individual departures,
    // so a 1-2 episode fork or small findings list survives ahead of noisy per-feed departures.
    ['maxFindings', 3],
    ['maxForkEpisodes', 2],
    ['maxForkParents', 2],
    ['maxDepartures', 0],
    ['maxFindings', 0],
    ['maxForkEpisodes', 0],
    ['maxForkParents', 0],
  ] as const) {
    const out = trim(key, floor);
    if (out !== null) return out;
  }
  return clampToMaxBytes(renderParts(limits));
}

/** The page for a height the digest can't be made for: historical data is off. */
export function heightDigestUnavailableText(origin: string): string {
  const base = origin.replace(/\/+$/, '');
  return `# stratum.work\n\nThis deployment serves no stored history, so it has no digest of a block height. How to read this site's data: ${base}/llms.txt\n`;
}
