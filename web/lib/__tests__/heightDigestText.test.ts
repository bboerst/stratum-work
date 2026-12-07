/**
 * /llms/height/<h>'s wording (lib/heightDigestText.ts), on the synthetic scenario: what it states and links, that a
 * routine observation is never presented as a finding (in the text or by its order), the glossary's words, and its size.
 */
import { describe, expect, it } from 'vitest';
import { heightDigestText, span } from '../heightDigestText';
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
    expect(s.get('Feeds (observed)')).toContain('| Alpha | 2 | 21 (2.1; 2.1) | 20 (2; 2) | 2 s (2 s) | +0 s (+0 s) |');
    expect(s.get('Feeds (observed)')).toContain('| Gamma | 1 | 30 (3; 3) | 30 (3; 3) | none (none) | +0.7 s (+0.7 s) |');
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

  it('is well under 10 KB, also with 30 feeds', () => {
    expect(Buffer.byteLength(page)).toBeLessThan(8500);
    const many: FeedPlan[] = [...FEEDS, ...Array.from({ length: 21 }, (_, i) => ({ feed: `Feed${String(i).padStart(2, '0')}`, lagMs: 1200 + i * 10, sets: i < 8 ? 'z' : undefined }))];
    const big = heightDigestText(digestOf(scenario(many, {}, INTERVAL_MS, many)), { origin: ORIGIN });
    expect(big).toContain('| Feed20 |');
    expect(big).toContain('20 more pairs with fewer identical sets');   // 28 + 2 pairs, 10 shown
    expect(Buffer.byteLength(big)).toBeLessThan(10_500);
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
      'The Alpha and Zeta feeds received 19 identical transaction sets (observed; the feed with fewer had 19 sets).',
      'One height is not evidence of a template provider in common',
    ]) expect(departs, sentence).toContain(sentence);
    expect(departs).not.toContain('Nothing.');
    // 14 departures, 12 written out: the page says the rest are in the JSON
    expect(departs.match(/^- /gm)).toHaveLength(13);
    expect(departs).toContain('- 2 more are in the JSON (`departures`).');
  });

  it('says when two feeds no longer receive identical sets', () => {
    expect(text(scenario(plan({ Theta: { sets: 'own' } })))).toContain(
      '- The Eta and Theta feeds received no identical transaction set here (observed); they did at 20 of the 20 heights before at which both sent sets.');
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
    expect(Buffer.byteLength(page)).toBeLessThan(10_500);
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
