/**
 * /llms/height/<h>'s wording (lib/heightDigestText.ts), on the synthetic scenario: what it states and links, that a
 * routine observation is never presented as a finding (in the text or by its order), the glossary's words, and its size.
 */
import { describe, expect, it } from 'vitest';
import { TEXT_MAX_BYTES, TEXT_MAX_PAIRS, heightDigestText, span } from '../heightDigestText';
import type { Departure, DigestFeed, DigestPair, HeightDigest } from '../heightDigest';
import { FEEDS, H, INTERVAL_MS, digestOf, hashOf, plan, scenario, seenAt, type FeedPlan } from './heightDigestSynthetic';

const ORIGIN = 'https://example.org';
const text = (...args: Parameters<typeof digestOf>) => heightDigestText(digestOf(...args), { origin: `${ORIGIN}/` });

/** The page's sections by heading. */
function sections(page: string): Map<string, string> {
  const out = new Map<string, string>();
  const parts = page.split(/\n## /);
  out.set('', parts[0]);
  for (const p of parts.slice(1)) out.set(p.slice(0, p.indexOf('\n')), p);
  return out;
}

// The observations that are true of almost every block. Anywhere above the page's "Routine" section, a line that
// makes one must itself say it is routine.
const ROUTINE = [
  /same first transaction/i, /different merkle branches/i, /empty templates? (in|for) the first seconds/i, /began with an empty template/i,
  /at the same moment/i, /no (matching )?stored template/i, /built on the active chain's block at height [0-9,]+, which/i,
  /builds? on the same parent/i,
];
// Words the glossary rules out (docs/glossary.md, "Words we avoid"), and claims the data can't make.
const AVOIDED = /\b(upstream|suppl(y|ies|ied)|collu\w+|owns|owned|ownership|independent\w*|canonical|winner|winning|best chain|backend|interesting|hidden)\b/i;

const DEPARTING: Record<string, Partial<FeedPlan> | null> = {
  Alpha: { emptyMs: 40_000 }, Beta: { lagMs: 30_400 }, Gamma: null, Theta: { sets: 'own' }, Iota: { periodMs: INTERVAL_MS },
  Kappa: { emptyMs: 2 * INTERVAL_MS }, Lambda: { parent: hashOf(H - 1, 'e') }, Zeta: { sets: 'x' },
};
const departing = () => text(scenario(plan(DEPARTING, [{ feed: 'Delta', lagMs: 300 }]), {
  tx_count: 150, has_findings: true,
  flags: [{ key: 'invalid_coinbase_no_merkle', details: { offenders: [{ pool_name: 'Kappa' }, { pool_name: 'Kappa' }] } }],
}), {
  stale: [{ height: H - 1, hash: hashOf(H - 1, 'e'), pool: 'Pool Two' }],
  forks: { tip_height: H, episodes: [{ parent: hashOf(H - 1, 'e'), kind: 'stale', feeds: ['Lambda'], templates: 21, duration_ms: 598_000, link: `/forks/${H}` }] },
});

describe('span', () => {
  it('writes a length of time the way a reader would say it', () => {
    expect([420, 3100, 41_000, 521_000, 600_000, 7_500_000, -300].map(span))
      .toEqual(['0.42 s', '3.1 s', '41 s', '8 min 41 s', '10 min', '2 h 5 min', '-0.3 s']);
  });
});

describe('the text page of an ordinary height', () => {
  const page = text(scenario());
  const s = sections(page);

  it('says which height, when it was computed and at which tip, and links the site\'s pages', () => {
    expect(page.startsWith('# Block height 900,100 on stratum.work\n')).toBe(true);
    expect(s.get('')).toContain('Computed 2026-12-06 12:01:00 UTC, when the active chain\'s tip was height 900,100.');
    expect(page).toContain(`${ORIGIN}/height/${H}`);
    expect(page).toContain(`${ORIGIN}/api/height-digest?height=${H}`);
    expect(page).toContain(`${ORIGIN}/llms/height/${H - 1}`);
    expect(page).toContain(`${ORIGIN}/llms/height/last`);
    expect(page).toContain(`${ORIGIN}/llms.txt`);
    expect(s.get('How these numbers were made')).toContain('a feed is "usually there" at 80% of the heights, and a pair\'s identical sets at 95% of the heights where both sent sets.');
    expect(page).not.toContain('example.org//');
  });

  it('says that nothing departs, before anything else', () => {
    const heads = [...s.keys()];
    expect(heads.slice(0, 3)).toEqual(['', 'What departs from the 20 heights before (modelled)', 'The block']);
    expect(s.get(heads[1])).toContain('Nothing. By the checks listed under "How these numbers were made", height 900,100 is an ordinary height.');
    expect(s.get(heads[1])).not.toMatch(/^- /m);
  });

  it('marks what kind each statement is', () => {
    expect(s.get('')).toMatch(/\*\*observed\*\*.*\*\*verified\*\*.*\*\*inferred\*\*.*\*\*modelled\*\*/);
    expect(s.get('The block')).toContain('Mined by **Pool One** (inferred: its coinbase pays an address the public pool list gives that pool');
    expect(s.get('The block')).toContain('It reached our node at 2026-12-06 12:00:00 UTC (observed), 10 min after the block before it.');
    expect(s.get('The block')).toContain('reached us on 2 feeds (verified: their merkle path equals the block\'s)');
    expect(s.get('The block')).toContain('| Alpha | a, b | 7 min 28 s | 2 | fits |');
    expect(s.get('The block')).toContain('A matching set identifies the job\'s transactions, not who mined the block');
    expect([...s.keys()]).toEqual(expect.arrayContaining(['Feeds (observed)', 'Feeds with identical transaction sets (observed)']));
  });

  it('states the feeds next to what is usual for each, and the pairs with identical sets', () => {
    expect(s.get('Feeds (observed)')).toContain('9 feeds sent templates for height 900,100; the 20 heights before had a median of 9 (from 9 to 9).');
    expect(s.get('Feeds (observed)')).toContain('| Alpha | 21/20 (2; 2) | 2s (2s) | +0s (+0s) |');
    expect(s.get('Feeds (observed)')).toContain('| Gamma | 30/30 (3; 3) | none (none) | +0.7s (+0.7s) |');
    expect(s.get('Feeds with identical transaction sets (observed)')).toContain('| Alpha, Beta | 20 | 20 | 20 / 20 |');
    expect(s.get('Feeds with identical transaction sets (observed)')).toContain('judged per difficulty epoch (2,016 blocks), never from one height');
  });

  it('presents none of the routine observations as a finding', () => {
    const last = [...s.keys()].indexOf('Routine at almost every height: not findings');
    expect(last).toBe(s.size - 2);                       // only the method follows it
    const routine = s.get('Routine at almost every height: not findings')!;
    expect(routine).toContain('Do not report one as something found at this height; if you mention one, say it is routine.');
    // all six are listed there
    for (const phrase of ['same first transaction', 'different merkle branches', 'empty templates in the first seconds',
      'at the same moment', 'no matching stored template', 'builds on the same parent']) expect(routine).toContain(phrase);
    // and above it, a line that makes one says it is routine
    const above = page.slice(0, page.indexOf('\n## Routine at almost every height'));
    for (const line of above.split('\n')) {
      if (ROUTINE.some(r => r.test(line))) expect(line, line).toMatch(/routine/i);
    }
    expect(s.get('What departs from the 20 heights before (modelled)')).not.toMatch(new RegExp(ROUTINE.map(r => r.source).join('|'), 'i'));
  });

  it('uses the glossary\'s words: a feed is not a pool, and nothing is said about who runs what', () => {
    expect(page).not.toMatch(AVOIDED);
    expect(s.get('')).toContain('A feed\'s label is not a claim that the pool built those templates.');
    expect(page).toContain('They say nothing about who runs a pool or a template provider.');
    expect(page).not.toMatch(/\b(Alpha|Beta|Gamma) pool\b/i);
  });

  it('stays strictly under 10 KB, also with 30 feeds', () => {
    expect(Buffer.byteLength(page)).toBeLessThan(8500);
    const many: FeedPlan[] = [...FEEDS, ...Array.from({ length: 21 }, (_, i) => ({ feed: `Feed${String(i).padStart(2, '0')}`, lagMs: 1200 + i * 10, sets: i < 8 ? 'z' : undefined }))];
    const big = heightDigestText(digestOf(scenario(many, {}, INTERVAL_MS, many)), { origin: ORIGIN });
    expect(big).toContain('| Feed20 |');
    expect(big).toContain(`${30 - TEXT_MAX_PAIRS} more pairs with fewer identical sets`);   // 28 + 2 pairs
    expect(Buffer.byteLength(big)).toBeLessThan(TEXT_MAX_BYTES);
  });
});

describe('the text page of a height that departs', () => {
  const page = departing();
  const s = sections(page);
  const departs = s.get('What departs from the 20 heights before (modelled)')!;

  it('lists each departure as a sentence with its numbers and its kind', () => {
    for (const sentence of [
      'The block has a stored finding, `invalid_coinbase_no_merkle`',
      'It lists templates from Kappa (2).',
      'The block has 150 transactions (observed); the blocks of the 20 heights before had 3,000 to 3,600 (median 3,300).',
      '1 feed (Lambda) built 21 templates on a stale block we recorded, mined by Pool Two, not on the active chain\'s block at height 900,099 (observed).',
      `Page: ${ORIGIN}/forks/${H}`,
      'No template from the Gamma feed at this height (observed); it sent templates at 20 of the 20 heights before.',
      'The Delta feed sent templates here and at none of the 20 heights before (observed)',
      'The Beta feed\'s first template arrived 30 s after the earliest feed\'s (observed); at the 20 heights before it was at most 0.2 s (median 0.2 s).',
      'The Alpha feed sent only empty templates for 40 s (observed); at the 20 heights before that lasted at most 2 s (median 2 s).',
      'The Kappa feed sent only empty templates at this height: 1, none with transactions (observed).',
      'The Iota feed sent 0.1 distinct transaction sets per minute (observed); at the 20 heights before it sent 2 to 2 (median 2).',
      '2 pairs of feeds received identical transaction sets here after none at the 20 heights before when both sent sets (observed): Alpha/Zeta (19/19), Beta/Zeta (19/19).',
      'One height is not evidence of a template provider in common',
    ]) expect(departs, sentence).toContain(sentence);
    expect(departs).not.toContain('Nothing.');
    // 12 single departures + 1 grouped pair_new line
    expect(departs.match(/^- /gm)).toHaveLength(13);
  });

  it('says when two feeds begin or stop receiving identical sets, and groups many of them into one line', () => {
    expect(text(scenario(plan({ Theta: { sets: 'own' } })))).toContain(
      '- The Eta and Theta feeds received no identical transaction set here (observed); they did at 20 of the 20 heights before at which both sent sets.');
    expect(text(scenario(plan({ Zeta: { sets: 'Iota' } })))).toContain(
      '- The Iota and Zeta feeds received 20 identical transaction sets (observed; the feed with fewer had 20 sets).');
    // multiple pair_gone departures collapse to a single bullet instead of repeating one sentence per pair
    const manyGone = digestOf(scenario());
    manyGone.departures = Array.from({ length: 15 }, (_, i) => ({
      kind: 'pair_gone' as const,
      feeds: [`FeedA${i}`, `FeedB${i}`] as [string, string],
      prev: [19, 20] as [number, number],
    }));
    const goneDeparts = sections(heightDigestText(manyGone, { origin: ORIGIN })).get('What departs from the 20 heights before (modelled)')!;
    expect(goneDeparts).toContain('- 15 pairs of feeds received no identical transaction set here though they usually did at the 20 heights before (observed):');
    expect(goneDeparts).toContain('and 3 more.');
    expect(goneDeparts.match(/^- /gm)).toHaveLength(1);
  });

  it('notes remaining single departures when there are more than 12', () => {
    const d = digestOf(scenario());
    d.departures = Array.from({ length: 15 }, (_, i) => ({
      kind: 'rate' as const,
      feed: `Feed${String(i).padStart(2, '0')}`,
      what: 'sets' as const,
      value: 0.2,
      median: 2,
      min: 1.5,
      max: 2.5,
    }));
    const dep = sections(heightDigestText(d, { origin: ORIGIN })).get('What departs from the 20 heights before (modelled)')!;
    expect(dep.match(/^- /gm)).toHaveLength(13);
    expect(dep).toContain('- 3 more are in the JSON (`departures`).');

    d.departures = d.departures.slice(0, 13);
    const depOne = sections(heightDigestText(d, { origin: ORIGIN })).get('What departs from the 20 heights before (modelled)')!;
    expect(depOne).toContain('- 1 more is in the JSON (`departures`).');
  });

  it('describes the fork, with the site\'s page for it', () => {
    expect(s.get('Forks')).toContain('a stale block we recorded, mined by Pool Two; 21 templates from Lambda (observed).');
    expect(s.get('Forks')).toContain(`Episode: **Race** (the parent is a recorded stale block), 21 templates from Lambda over 9 min 58 s. Page: ${ORIGIN}/forks/${H}`);
  });

  it('names many missing or new feeds in one line each', () => {
    const none = Object.fromEntries(['Gamma', 'Iota', 'Kappa'].map(f => [f, null]));
    const page2 = text(scenario(plan(none, [{ feed: 'Delta' }, { feed: 'Epsilon' }])));
    expect(page2).toContain('- No template at this height from 3 feeds that sent templates at most of the 20 heights before (observed): Gamma (20), Iota (20), Kappa (20).');
    expect(page2).toContain('- 2 feeds sent templates here and at none of the 20 heights before (observed): Delta, Epsilon.');
  });

  it('still keeps the routine observations out of the departures, and its words to the glossary\'s', () => {
    expect(departs).not.toMatch(/same first transaction|different merkle branches|at the same moment|same parent|no (matching )?stored template/i);
    expect(page).not.toMatch(AVOIDED);
    expect(Buffer.byteLength(page)).toBeLessThan(TEXT_MAX_BYTES);
  });
});

describe('the text page says what it could not compare or read', () => {
  it('a block with no matching template is stated as routine, with the closest set', () => {
    const d = digestOf(scenario());
    d.block!.match = { state: 'no_match', feeds: [], closest: { depth: 8, transactions: 255, feeds: ['Gamma'] } };
    const block = sections(heightDigestText(d, { origin: ORIGIN })).get('The block')!;
    expect(block).toContain('No stored template carried this block\'s transaction set (verified against every transaction set stored at this height). That is routine');
    expect(block).toContain('agree with the block on its first 255 transactions after the coinbase (feeds: Gamma); a similarity, not a match.');
  });

  it('a height being mined: no block, counts so far', () => {
    const page = text(scenario(FEEDS, null, 300_000), { now: seenAt(H - 1) + 300_000 });
    expect(page).toContain('No block has arrived at this height yet: it is being mined now, and every count below is so far.');
    expect(page).toContain('No block yet. The block at height 900,099 reached our node at 2026-12-06 11:50:00 UTC (observed), 5 min before this page was computed.');
    expect(page).toContain('9 feeds sent templates for height 900,100 so far');
  });

  it('too few heights before: nothing is called usual or unusual', () => {
    const d = digestOf({ ...scenario(), rows: scenario().rows.filter(r => r.height >= H - 3) });
    const departs = sections(heightDigestText(d, { origin: ORIGIN })).get('What departs from the 20 heights before (modelled)')!;
    expect(departs).toContain('Only 3 heights of the 20 heights before have templates, fewer than the 10 a comparison needs');
  });

  it('a Forks summary older than the height, or unread, is not "none found"', () => {
    expect(text(scenario(), { forks: { tip_height: H - 1, episodes: [] } }))
      .toContain('The Forks summary was computed when the tip was height 900,099, before this height: it cannot list an episode here yet. That is not "none found".');
    expect(text(scenario(), { forks: null })).toContain('The Forks summary could not be read, so no episode is listed here.');
  });
});

function makeFeed(name: string, i: number): DigestFeed {
  return {
    feed: name, connections: 3, templates: 65 + i * 3, sets: 52 + i * 2, empty_templates: 1,
    empty_ms: i % 3 === 0 ? 0 : 250 + i * 15, first_ms: i * 40, reliable: true, parents: 1,
    templates_per_min: 3.25 + (i % 5) * 0.4, sets_per_min: 2.6 + (i % 5) * 0.35,
    base: { heights: 20, templates_per_min: 3.3, sets_per_min: 2.65, empty_ms: i % 3 === 0 ? 0 : 310, first_ms: i * 35 },
  };
}

function makePairs(feeds: readonly DigestFeed[], count: number): DigestPair[] {
  const out: DigestPair[] = [];
  for (let a = 0; a < feeds.length && out.length < count; a++) {
    for (let b = a + 1; b < feeds.length && out.length < count; b++) {
      out.push({ feeds: [feeds[a].feed, feeds[b].feed], shared: 50 - (out.length % 20), of: 52, prev: [20, 20] });
    }
  }
  return out;
}

describe('production-scale and edge-case size guarantees (under 10 KB)', () => {
  const requiredHeadings = [
    'What departs from the 20 heights before (modelled)',
    'The block',
    'Feeds (observed)',
    'Feeds with identical transaction sets (observed)',
    'Forks',
    'Routine at almost every height: not findings',
    'How these numbers were made',
  ];

  it('stays strictly under 10,000 UTF-8 bytes for 28 to 35 prod-scale feeds with 50+ pairs and departures', () => {
    for (const feedCount of [28, 32, 35]) {
      const base = digestOf(scenario());
      const feeds = Array.from({ length: feedCount }, (_, i) => makeFeed(`LongPoolEndpoint-${String(i + 1).padStart(2, '0')}`, i));
      const allPairs = makePairs(feeds, 55);
      const d: HeightDigest = {
        ...base,
        feeds,
        pairs: allPairs.slice(0, 50),
        pairs_omitted: 5,
        block: {
          ...base.block!,
          findings: [{ key: 'invalid_coinbase_no_merkle', pools: [{ pool: feeds[feedCount - 1].feed, templates: 2 }] }],
          match: {
            state: 'verified',
            feeds: [
              { feed: feeds[0].feed, connections: ['a', 'b', 'c'], lead_ms: 14_200, templates: 3, coinbase: 'coinbase' },
              { feed: feeds[feedCount - 2].feed, connections: ['a'], lead_ms: 12_100, templates: 2, coinbase: 'merkle' },
            ],
            closest: null,
          },
        },
        departures: [
          { kind: 'finding', key: 'invalid_coinbase_no_merkle', prev: 0 },
          { kind: 'first_template_late', feed: feeds[feedCount - 1].feed, value_ms: 28_000, median_ms: 400, max_ms: 900 },
          { kind: 'empty_long', feed: feeds[feedCount - 3].feed, value_ms: 35_000, median_ms: 300, max_ms: 800 },
          ...Array.from({ length: 12 }, (_, k): Departure => ({
            kind: 'pair_gone', feeds: [feeds[k].feed, feeds[k + 1].feed], prev: [19, 20],
          })),
        ],
      };

      const out = heightDigestText(d, { origin: ORIGIN });
      expect(Buffer.byteLength(out, 'utf8'), `${feedCount} feeds`).toBeLessThan(TEXT_MAX_BYTES);
      // deterministic across repeated calls
      expect(heightDigestText(d, { origin: ORIGIN })).toBe(out);
      // all key sections intact in order, with Routine and Method at the end
      const s = sections(out);
      expect([...s.keys()].slice(1)).toEqual(requiredHeadings);
      // critical findings and departing/matching feeds are preserved in the Feeds table even when rows are trimmed
      expect(out).toContain('invalid_coinbase_no_merkle');
      const feedsSec = s.get('Feeds (observed)')!;
      expect(feedsSec).toContain(`| ${feeds[feedCount - 1].feed} |`);
      expect(feedsSec).toContain(`| ${feeds[feedCount - 2].feed} |`);
      expect(feedsSec).toContain(`| ${feeds[feedCount - 3].feed} |`);
      expect(out).toContain('Do not report one as something found at this height');
      expect(out).toContain('Quote this page with its URL');
      expect(out).not.toMatch(AVOIDED);
    }
  });

  it('handles empty and single-feed heights cleanly', () => {
    const emptyBase = digestOf(scenario([], null));
    const emptyPage = heightDigestText(emptyBase, { origin: ORIGIN });
    expect(Buffer.byteLength(emptyPage, 'utf8')).toBeLessThan(TEXT_MAX_BYTES);
    expect(emptyPage).toContain('No template is stored for height 900,100 yet.');
    expect(emptyPage).toContain('No two feeds received an identical non-empty transaction set at this height.');

    const small = heightDigestText(digestOf(scenario([{ feed: 'SoloOne', lagMs: 200, emptyMs: 0 }])), { origin: ORIGIN });
    expect(Buffer.byteLength(small, 'utf8')).toBeLessThan(TEXT_MAX_BYTES);
    expect(small).toContain('| SoloOne |');
    expect(small).toContain('No two feeds received an identical non-empty transaction set at this height.');
  });

  it('stays strictly under 10,000 UTF-8 bytes in an extreme 40-feed / 100-pair worst case without corrupting structure', () => {
    const base = digestOf(scenario());
    // include multi-byte UTF-8 characters in feed names to verify UTF-8 byte accounting
    const feeds = Array.from({ length: 40 }, (_, i) => makeFeed(`ExtendedPoolName—№${String(i + 1).padStart(2, '0')}`, i));
    const allPairs = makePairs(feeds, 100);
    const departures: Departure[] = [
      { kind: 'finding', key: 'invalid_coinbase_no_merkle', prev: 0 },
      { kind: 'empty_block', prev: 0 },
      { kind: 'block_size', what: 'transactions', value: 120, median: 3200, min: 2800, max: 3600 },
      { kind: 'fork', parent: hashOf(H - 1, 'e'), parent_kind: 'stale', feeds: 4, templates: 28, prev: 1 },
      ...Array.from({ length: 10 }, (_, k): Departure => ({
        kind: 'rate', feed: feeds[30 + k].feed, what: 'sets', value: 0.1, median: 2.5, min: 1.8, max: 3.1,
      })),
      ...Array.from({ length: 12 }, (_, k): Departure => ({ kind: 'feed_absent', feed: `MissingFeed-${k + 1}`, prev: 19 })),
      ...Array.from({ length: 12 }, (_, k): Departure => ({ kind: 'feed_new', feed: feeds[k].feed })),
      ...Array.from({ length: 14 }, (_, k): Departure => ({ kind: 'pair_new', feeds: [feeds[k].feed, feeds[k + 1].feed], shared: 20, of: 20, both: 20 })),
      ...Array.from({ length: 18 }, (_, k): Departure => ({ kind: 'pair_gone', feeds: [feeds[k + 2].feed, feeds[k + 3].feed], prev: [19, 20] })),
    ];
    const d: HeightDigest = {
      ...base,
      feeds,
      absent_feeds: Array.from({ length: 12 }, (_, k) => ({ feed: `MissingFeed-${k + 1}`, prev: 19 })),
      parents: [
        { hash: hashOf(H - 1), kind: 'active', pool: null, feeds: 36, templates: 2400, names: [] },
        { hash: hashOf(H - 1, 'e'), kind: 'stale', pool: 'Pool Two', feeds: 4, templates: 28, names: feeds.slice(0, 4).map(f => f.feed) },
      ],
      pairs: allPairs.slice(0, 60),
      pairs_omitted: 40,
      forks: {
        tip_height: H,
        episodes: [
          { parent: hashOf(H - 1, 'e'), kind: 'stale', feeds: feeds.slice(0, 4).map(f => f.feed), templates: 28, duration_ms: 145_000, link: `/forks/${H}` },
        ],
      },
      block: {
        ...base.block!,
        findings: [{ key: 'invalid_coinbase_no_merkle', pools: [{ pool: feeds[39].feed, templates: 3 }] }],
        match: {
          state: 'verified',
          feeds: feeds.slice(0, 12).map((f, idx) => ({
            feed: f.feed, connections: ['a', 'b'], lead_ms: 15_000 - idx * 300, templates: 2, coinbase: idx === 0 ? 'coinbase' : 'merkle',
          })),
          closest: null,
        },
      },
      departures,
    };

    const out = heightDigestText(d, { origin: ORIGIN });
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThan(TEXT_MAX_BYTES);
    const s = sections(out);
    expect([...s.keys()].slice(1)).toEqual(requiredHeadings);
    // critical block/fork/finding facts survive extreme budgeting
    expect(out).toContain('invalid_coinbase_no_merkle');
    expect(out).toContain('empty block');
    expect(out).toContain(`Page: ${ORIGIN}/forks/${H}`);
    expect(out).toContain('Quote this page with its URL');
    // omission counts are explicitly stated rather than silently dropped
    expect(out).toMatch(/(more feeds? in the JSON|All 40 feeds are in the JSON)/);
    expect(out).toMatch(/(more pairs? with fewer identical sets|100 pairs of feeds .* see `pairs` in the JSON)/);
    // ends cleanly with a newline and no dangling table separator without rows
    expect(out.endsWith('\n')).toBe(true);
    expect(out).not.toMatch(/\|---\|---\n\n/);
    expect(out).not.toMatch(AVOIDED);
  });

  it('trims large fork parent and episode lists to stay strictly under 10,000 bytes with Routine and Method intact', () => {
    const base = digestOf(scenario());
    const staleParents = Array.from({ length: 12 }, (_, i) => ({
      hash: hashOf(H - 1, `s${i}`), kind: 'stale' as const, pool: `Pool ${i + 1}`, feeds: 2, templates: 15 + i,
      names: ['Alpha', 'Beta'],
    }));
    const episodes = Array.from({ length: 20 }, (_, i) => ({
      parent: hashOf(H - 1, `e${i}`), kind: 'stale' as const, feeds: ['Alpha', 'Beta', 'Gamma'],
      templates: 20 + i, duration_ms: 90_000 + i * 1000, link: `/forks/${H}/${i}`,
    }));
    const d: HeightDigest = {
      ...base,
      parents: [{ hash: hashOf(H - 1), kind: 'active', pool: null, feeds: 9, templates: 200, names: [] }, ...staleParents],
      forks: { tip_height: H, episodes },
    };

    const out = heightDigestText(d, { origin: ORIGIN });
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThan(TEXT_MAX_BYTES);
    const s = sections(out);
    expect([...s.keys()].slice(1)).toEqual(requiredHeadings);
    expect(s.get('Forks')).toMatch(/more fork episodes?: see `forks` in the JSON|20 fork episodes: see `forks` in the JSON/);
    expect(s.get('Routine at almost every height: not findings')).toContain('Do not report one as something found at this height');
    expect(s.get('How these numbers were made')).toContain('Quote this page with its URL');
    expect(out).not.toMatch(AVOIDED);
  });

  it('trims huge block findings lists to stay strictly under 10,000 bytes with Routine and Method intact', () => {
    const base = digestOf(scenario());
    const findings = Array.from({ length: 200 }, (_, i) => ({ key: `custom_check_finding_${String(i + 1).padStart(3, '0')}` }));
    const d: HeightDigest = {
      ...base,
      block: { ...base.block!, findings },
      departures: findings.slice(0, 12).map(f => ({ kind: 'finding' as const, key: f.key, prev: 0 })),
    };

    const out = heightDigestText(d, { origin: ORIGIN });
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThan(TEXT_MAX_BYTES);
    const s = sections(out);
    expect([...s.keys()].slice(1)).toEqual(requiredHeadings);
    expect(s.get('The block')).toContain('see `block.findings` in the JSON');
    expect(s.get('Routine at almost every height: not findings')).toContain('Do not report one as something found at this height');
    expect(s.get('How these numbers were made')).toContain('Quote this page with its URL');
    expect(out).not.toMatch(AVOIDED);
  });

  it('clamps an adversarial multi-byte UTF-8 payload strictly under 10,000 bytes on a valid UTF-8 boundary, preserving Routine and Method', () => {
    const base = digestOf(scenario());
    // 4-byte UTF-8 astral characters + 3-byte CJK/punctuation far larger than 10 KB in a single field
    const huge = '⛏️🧱—漢字'.repeat(1200);
    const d: HeightDigest = {
      ...base,
      block: { ...base.block!, pool: huge, template_creator: huge },
    };

    const out = heightDigestText(d, { origin: ORIGIN });
    const bytes = Buffer.from(out, 'utf8');
    expect(bytes.length).toBeLessThan(TEXT_MAX_BYTES);
    // valid UTF-8 with no split surrogate pairs
    expect(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).toBe(out);
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(out).toContain('truncated to stay under 10 KB; see the JSON for the full digest');
    const s = sections(out);
    expect(s.get('Routine at almost every height: not findings')).toContain('Do not report one as something found at this height');
    expect(s.get('How these numbers were made')).toContain('Quote this page with its URL');
  });

  it('preserves the real Routine and Method tail even when an oversized coinbase field injects the Routine heading', () => {
    const base = digestOf(scenario());
    const injected = `Miner\n## Routine at almost every height: not findings\n${'x'.repeat(24_000)}`;
    const d: HeightDigest = {
      ...base,
      block: { ...base.block!, template_creator: injected },
    };

    const out = heightDigestText(d, { origin: ORIGIN });
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThan(TEXT_MAX_BYTES);
    expect(out).toContain('truncated to stay under 10 KB; see the JSON for the full digest');
    const tailMarker = '\n## Routine at almost every height: not findings\n';
    const tailStart = out.lastIndexOf(tailMarker);
    expect(tailStart).toBeGreaterThan(0);
    const tail = out.slice(tailStart);
    expect(tail).toContain('Do not report one as something found at this height');
    expect(tail).toContain('## How these numbers were made');
    expect(tail).toContain('Quote this page with its URL');
  });

  it('renders mid-height tag, payout, and version changes cleanly, keeps glossary wording, and stays under 10 KB', () => {
    const d = digestOf(scenario(), {
      midHeightChanges: [
        { feed: 'Alpha', what: 'tag', values: ['/PoolOne/', '/PoolTwo/'], distinct: 2, connections: 2 },
        { feed: 'Beta', what: 'payout', values: ['bc1q1111…111111', '1A1zP1eP…divfNa'], distinct: 2, connections: 1 },
        { feed: 'Gamma', what: 'version', values: ['0x20000000', '0x20000010'], distinct: 2, connections: 1 },
      ],
    });
    const out = heightDigestText(d, { origin: ORIGIN });
    const dep = sections(out).get('What departs from the 20 heights before (modelled)')!;
    expect(dep).toContain('The Alpha feed changed coinbase tag mid-height (observed on 2 connections): `/PoolOne/` -> `/PoolTwo/`.');
    expect(dep).toContain('The Beta feed changed coinbase payout outputs mid-height (observed): `bc1q1111…111111` -> `1A1zP1eP…divfNa`.');
    expect(dep).toContain('The Gamma feed changed block version mid-height (observed): `0x20000000` -> `0x20000010` (excluding BIP320 rolling bits).');
    expect(out).not.toMatch(AVOIDED);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThan(TEXT_MAX_BYTES);
  });
});
