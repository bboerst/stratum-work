/**
 * The words of the height digest (lib/heightDigest.ts) shared by its text page (lib/heightDigestText.ts) and the
 * redesigned Block page (#459): no runtime import of the digest's server code, so the browser can use them.
 */
import type { Departure, HeightDigest } from './heightDigest';

export const int = (n: number) => Math.round(n).toLocaleString('en-US');
export const plural = (n: number, word: string, many = `${word}s`) => `${int(n)} ${n === 1 ? word : many}`;
export const utc = (ms: number) => `${new Date(ms).toISOString().replace('T', ' ').slice(0, 19)} UTC`;
export const dec = (x: number) => (Math.abs(x) >= 100 ? int(x) : Math.abs(x) >= 10 ? x.toFixed(1) : x.toFixed(2)).replace(/\.0+$|(\.\d*[1-9])0+$/, '$1');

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

export function size(bytes: number): string {
  return bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(2)} MB` : `${int(bytes / 1000)} kB`;
}

export const FINDING: Record<string, string> = {
  invalid_coinbase_no_merkle: 'an invalid coinbase: empty templates paying more than the block subsidy, or templates with coinbase outputs below 0 or above 21 million BTC or totalling above 21 million BTC',
  prev_hash_fork: 'templates at this height on more than one parent',
};
export const FIT: Record<string, string> = { coinbase: 'fits', layout: 'layout only', merkle: 'set only' };
export const list = (names: readonly string[], max = 8) =>
  names.length <= max ? names.join(', ') : `${names.slice(0, max).join(', ')} and ${int(names.length - max)} more`;
export const MATCH_WORD = { verified: 'with a matching template', no_match: 'without one', empty_block: 'empty', unknown: 'not compared yet' } as const;

const changeTransition = (values: readonly string[], distinct: number) => {
  const shown = values.map(v => (v === '' ? '(none)' : `\`${v}\``)).join(' -> ');
  return distinct > values.length ? `${shown} (${int(distinct)} distinct)` : shown;
};

/** One departure as a sentence (the text page lists them; the Block page too, #459). `base` prefixes page paths. */
export function departure(dp: Departure, d: HeightDigest, base: string, n: number): string {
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
    case 'mid_height_change': {
      const obs = dp.connections > 1 ? `observed on ${plural(dp.connections, 'connection')}` : 'observed';
      const vals = changeTransition(dp.values, dp.distinct);
      if (dp.what === 'version') {
        return `The ${dp.feed} feed changed block version mid-height (${obs}): ${vals} (excluding BIP320 rolling bits).`;
      }
      if (dp.what === 'payout') {
        return `The ${dp.feed} feed changed coinbase payout outputs mid-height (${obs}): ${vals}.`;
      }
      return `The ${dp.feed} feed changed coinbase tag mid-height (${obs}): ${vals}.`;
    }
  }
}
