/**
 * The text served at /llms/providers (lib/providersGuide.ts) and its route: each provider as a row with its feeds, the
 * pool its templates pay and its blocks; the evidence between a row's feeds; feeds whose templates pay another pool;
 * the strongest partial overlaps, never a pair under one provider; what the page doesn't show, the kind of each
 * statement, the tip and the time; the glossary's words and none that claim more; its size; and a response every
 * client gets as plain text, with words to repeat when there is nothing to state.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveEvidence, type ProvidersEvidence } from '../providersEvidence';
import { PARTIAL_MAX, providersGuide, sameName } from '../providersGuide';
import { E, largeEpoch, smallEpoch } from './providersEvidenceFixture';

const last = deriveEvidence(smallEpoch());
const current: ProvidersEvidence = deriveEvidence({ ...smallEpoch({ heights: 600, blocks: 700, epoch: E + 1 }), generated_at: Date.UTC(2026, 11, 6, 14, 5) });
const page = (o: Partial<Parameters<typeof providersGuide>[0]> = {}) =>
  providersGuide({ origin: 'https://example.org/', last, current, currentEpoch: E + 1, ...o });
/** One epoch's section of the page. */
const section = (text: string, epoch: number) => {
  const from = text.indexOf(`\n## Epoch ${epoch}`);
  expect(from, `epoch ${epoch}`).toBeGreaterThan(0);
  const to = text.indexOf('\n## ', from + 1);
  return text.slice(from, to);
};
/** Words that claim a direction, an agreement, who runs what, or that nothing is shared. */
const CLAIMS = /\bupstream|\bsuppl(y|ies|ied|ier)|\bcollu|\bowns\b|\bowner|\bindependen/i;

describe('providersGuide', () => {
  it('states the tip, the time it was computed and the URL to quote, first', () => {
    const text = page();
    expect(text.startsWith('# Template providers: which feeds share one, and on what evidence\n')).toBe(true);
    // the current epoch's result is the newest: its time and tip
    expect(text).toContain('Computed 2026-12-06 14:05 UTC (`generated_at` 1796565900000) at tip height 978,744 (`tip_height` 978744). Quote this URL with both: https://example.org/llms/providers');
    expect(text.indexOf('Computed 2026-12-06')).toBeLessThan(text.indexOf('## Read this first'));
    expect(text.indexOf('## Read this first')).toBeLessThan(text.indexOf('## Epoch'));
    expect(text).not.toContain('example.org//');
  });

  it('says what the page does not show and the kind of each statement, in the glossary\'s words', () => {
    const text = page();
    expect(text).toContain('"One template provider serves these feeds."');
    expect(text).toContain('the modelled coalition count joins providers paying the same pool into one unit and names no one');
    expect(text).toContain('**What this page does not show.** Who runs a template provider, which pool a provider belongs to, or why feeds share one.');
    expect(text).toContain('A feed alone in its row has a provider of its own *on our feeds*');
    expect(text).toContain('*Observed*: the counts');
    expect(text).toContain('*Modelled*: the template providers');
    expect(text).toContain('*Verified*: nothing here; https://example.org/api/block-template-matches?height=<height>');
    expect(text).toContain('what the glossary calls a **proxy pool** (also *front*): its templates pay or name a different pool than the feed\'s own');
    expect(text).toContain('a business arrangement, white-labelling or a rental is not distinguished');
    expect(text).toContain('Feeds excluded from the live site are included: these are counts of finished heights (history)');
    expect(text).toContain('No payout address or script is given');
    expect(text).toContain('at least 80% of the smaller node\'s sets and each has at least 5');
    expect(text).toContain("https://example.org/api/template-providers/evidence?epoch=last (or `epoch=current`, or an epoch's number: `epoch=484`)");
    expect(text).toContain('https://example.org/llms.txt');
  });

  it('uses no word that claims a direction, an agreement, who runs what, or that nothing is shared', () => {
    for (const text of [page(), page({ last: deriveEvidence(largeEpoch(30)) }), page({ last: null, current: null, currentEpoch: null })]) {
      expect(text.match(CLAIMS)?.[0]).toBeUndefined();
    }
  });

  it('gives each provider as a row: its feeds, the pool its templates pay, its blocks', () => {
    const s = section(page(), E);
    expect(s).toContain(`## Epoch ${E}: heights 975,744 to 977,759 (the last full epoch)`);
    expect(s).toContain('Final: all 2,016 heights are counted and all 2,016 blocks are in. Its blocks are dated 2026-11-14 to 2026-11-27 (header times).');
    expect(s).toContain('Coalition (modelled): >1/2 2 (top 1: 30.1%, −19.9%), >1/3 1–2; proven 0%, unplaced 9.9%.');
    expect(s).toContain('**one template provider serves the feeds in a row** (modelled, from observed sets)');
    expect(s).toContain('| # | Feeds it serves | Pool its templates pay | Blocks counted for it |');
    // three feeds on one pool, and another feed's smaller node paying it
    expect(s).toContain('| 1 | FrontOne, FrontTwo, PoolA | Pool A; also a smaller node of the PoolE feed (12 sets) | 606 |');
    // two feeds, two pools
    expect(s).toContain('| 2 | PoolB, PoolC | PoolB: Pool B; PoolC: Pool C | 505 (Pool B 303, Pool C 202) |');
    // a feed paying another pool has that pool's blocks counted for it; the pool's own feed has none
    expect(s).toContain('| 3 | FrontD | Pool D | 404 |');
    expect(s).toContain('| 5 | PoolD | Pool D | 0 |');
    expect(s).toContain('| 6 | Kpool | Solo K | 0 |');
    expect(s).toContain('Blocks counted for no row: 100 with miner-built templates, 100 by pools not on our feeds, 100 unidentified. With the rows above that is all 2,016 blocks.');
    // PoolE's unidentified node (3 sets) serves no feed and has no blocks: counted, not listed
    expect(s).toContain('1 more node stands alone, with no blocks and no feed listed');
    expect(s).not.toContain('| 7 |');
  });

  it('gives the counts between the feeds of one row, the weakest pair first, and says when two are joined through others', () => {
    const s = section(page(), E);
    const rows = s.split('\n').filter(l => /^\| \d+ \| \w+ \((pays|unidentified)/.test(l));
    expect(rows).toEqual([
      '| 1 | FrontOne (pays Pool A) | FrontTwo (pays Pool A) | 240 | 400 | 60.0% (below 80%: one provider through the row\'s other nodes) |',
      '| 1 | PoolA (pays Pool A) | FrontOne (pays Pool A) | 490 | 500 | 98.0% |',
      '| 1 | PoolA (pays Pool A) | FrontTwo (pays Pool A) | 396 | 400 | 99.0% |',
      '| 2 | PoolB (pays Pool B) | PoolC (pays Pool C) | 597 | 600 | 99.5% |',
    ]);
    // a row of six feeds has 15 pairs: the three weakest, and how strong the rest are
    const six = largeEpoch(6);
    for (const n of six.nodes) if (n.sets > 10_000) n.pool_id = 1;
    for (const p of six.pairs) if (p.pool_a !== null && p.pool_b !== null) { p.pool_a = 1; p.pool_b = 1; p.shared = 17_900; }
    const big = section(page({ last: deriveEvidence(six) }), E);
    expect(big).toMatch(/\| 1 \| 12 more pairs \| \| \| \| at least \d\d\.\d% each \|/);
  });

  it('lists the feeds whose templates pay another pool, and keeps apart a feed that may be the pool under another name', () => {
    const s = section(page(), E);
    expect(s).toContain('Each line is a feed whose templates pay a pool other than the feed\'s own:');
    const at = s.indexOf('### Feeds whose templates pay another pool');
    const rows = s.slice(at, s.indexOf('###', at + 5)).split('\n').filter(l => l.startsWith('| ') && !l.startsWith('| Feed'));
    expect(rows).toEqual([
      '| FrontD | Pool D | 900 | 2,700 | #3 | PoolD |',
      '| FrontOne | Pool A | 500 | 1,500 | #1 | FrontTwo, PoolA, PoolE |',
      '| FrontTwo | Pool A | 400 | 1,200 | #1 | FrontOne, PoolA, PoolE |',
      '| PoolE | Pool A | 12 | 36 | #1 | FrontOne, FrontTwo, PoolA |',
    ]);
    expect(s).toContain('Not listed, because no other feed pays the same pool, so it may be one pool under two names (a feed\'s label is ours): Kpool pays Solo K.');
    // none: said, not left blank
    const none = smallEpoch();
    none.nodes = none.nodes.filter(n => n.feed.startsWith('Pool') && n.pool_id !== 1 || n.feed === 'PoolA');
    none.pairs = [];
    expect(section(page({ last: deriveEvidence(none) }), E)).toContain('None in this epoch (observed)');
  });

  it('gives the strongest partial overlaps between feeds under different providers, with counts, and never a pair under one', () => {
    const s = section(page(), E);
    const at = s.indexOf('### Partial overlap between feeds under different providers');
    const part = s.slice(at);
    expect(part).toContain('3 pairs of nodes of different feeds under different providers both received at least one set, 1 of them 5 sets or more; that one:');
    expect(part.split('\n').filter(l => l.startsWith('| ') && !l.startsWith('| Feed'))).toEqual([
      '| FrontD (pays Pool D), #3 | PoolD (pays Pool D), #5 | 175 | 700 | 25.0% |',
    ]);
    // production's size: the strongest few, the largest share first, no pair of one provider, none on a handful of sets
    const big = deriveEvidence(largeEpoch(30));
    const text = section(page({ last: big }), E);
    const rows = text.slice(text.indexOf('### Partial overlap')).split('\n').filter(l => l.startsWith('| ') && !l.startsWith('| Feed'));
    expect(rows).toHaveLength(PARTIAL_MAX);
    expect(text).toContain(`of those, the ${PARTIAL_MAX} with the largest share:`);
    const shares = rows.map(r => Number(r.split('|')[5].trim().replace('%', '')));
    expect(shares).toEqual([...shares].sort((a, b) => b - a));
    for (const r of rows) {
      const [a, b] = r.split('|').slice(1, 3).map(c => c.trim().split(', ').pop());
      if (a !== 'no row') expect(a).not.toBe(b);
      expect(Number(r.split('|')[3].trim().replace(/,/g, ''))).toBeGreaterThanOrEqual(5);
    }
    // none: said, with how many had fewer in common
    const few = smallEpoch();
    few.pairs = few.pairs.filter(p => !(p.feed_a === 'FrontD' && p.feed_b === 'PoolD'));
    expect(section(page({ last: deriveEvidence(few) }), E)).toContain('both received 5 transaction sets or more (2 pairs had fewer in common)');
  });

  it('marks the current epoch provisional, with what is counted so far', () => {
    const s = section(page(), E + 1);
    expect(s).toContain(`## Epoch ${E + 1}: heights 977,760 to 979,775 (the current epoch, provisional)`);
    expect(s).toContain('Provisional: 600 of 2,016 heights are counted and 700 of its blocks are in so far. A height is counted two hours after its block, so the rows below can still change.');
    expect(s).toContain('| 1 | FrontOne, FrontTwo, PoolA |');
    // the last full epoch in its first two hours: every block in, the last heights not counted yet
    const closing = section(page({ last: deriveEvidence(smallEpoch({ heights: 2004 })) }), E);
    expect(closing).toContain('(the last full epoch, provisional)');
    expect(closing).toContain('Provisional: 2,004 of 2,016 heights are counted');
  });

  it('says so when an epoch, or everything, has nothing counted', () => {
    const early = page({ current: null });
    expect(early).toContain(`## Epoch ${E + 1} (the current epoch)\n\nNothing is counted for it yet`);
    expect(early).toContain('Computed 2026-12-06 14:03 UTC');                          // the last full epoch's time
    const fresh = page({ last: null });
    expect(fresh).toContain(`## Epoch ${E} (the last full epoch)\n\nNo transaction sets are counted for it.`);
    const nothing = page({ last: null, current: null, currentEpoch: null });
    expect(nothing).toContain('Nothing is counted yet');
    expect(nothing).toContain('don\'t answer from memory');
    expect(nothing).not.toContain('## Epoch');
  });

  it('keeps a name on one line of one table cell', () => {
    const odd = smallEpoch();
    odd.poolNames.set(4, 'Pool | D\nLtd');
    const s = section(page({ last: deriveEvidence(odd) }), E);
    expect(s).toContain('| 3 | FrontD | Pool / D Ltd | 404 |');
  });

  it('stays under about 15 KB for two epochs the size of production\'s', () => {
    const big = deriveEvidence(largeEpoch(30));
    const now = deriveEvidence({ ...largeEpoch(30, E + 1), heights: 600 });
    const text = providersGuide({ origin: 'https://stratum.work', last: big, current: now, currentEpoch: E + 1 });
    expect(big.providers.length).toBeGreaterThan(25);
    // the fixture is heavier than production (longer names, every pair with sets in common, ten feeds paying another pool)
    expect(Buffer.byteLength(text)).toBeLessThan(15.5 * 1024);
    expect(Buffer.byteLength(page())).toBeLessThan(11 * 1024);
  });
});

describe('providersGuide: the alias line looks at each feed\'s largest node only (#417)', () => {
  // SigmaX: most sets pay Pool S (also paid by PoolS), a smaller node pays Pool O. WhiteB pays WhitePool, and only a
  // small node of LuxQ pays it too. Kpool pays Solo K, nobody else does.
  const ev: ProvidersEvidence = {
    ...last,
    nodes: [
      { feed: 'SigmaX', pool: 'Pool S', sets: 30000, templates: 90000, provider: 0 },
      { feed: 'PoolS', pool: 'Pool S', sets: 20000, templates: 60000, provider: 1 },
      { feed: 'LuxQ', pool: 'LuxQ', sets: 15000, templates: 45000, provider: 2 },
      { feed: 'SigmaX', pool: 'Pool O', sets: 8000, templates: 24000, provider: 3 },
      { feed: 'WhiteB', pool: 'WhitePool', sets: 5000, templates: 15000, provider: 4 },
      { feed: 'Kpool', pool: 'Solo K', sets: 900, templates: 2700, provider: 5 },
      { feed: 'LuxQ', pool: 'WhitePool', sets: 17, templates: 295, provider: 6 },
    ],
    providers: [
      { feeds: ['SigmaX'], payers: ['Pool S'], nodes: [0], blocks: 10, block_pools: [{ pool: 'Pool S', blocks: 10 }] },
      { feeds: ['PoolS'], payers: ['Pool S'], nodes: [1], blocks: 0, block_pools: [] },
      { feeds: ['LuxQ'], payers: ['LuxQ'], nodes: [2], blocks: 5, block_pools: [{ pool: 'LuxQ', blocks: 5 }] },
      { feeds: [], payers: ['Pool O'], nodes: [3], blocks: 2, block_pools: [{ pool: 'Pool O', blocks: 2 }] },
      { feeds: ['WhiteB'], payers: ['WhitePool'], nodes: [4], blocks: 1, block_pools: [{ pool: 'WhitePool', blocks: 1 }] },
      { feeds: ['Kpool'], payers: ['Solo K'], nodes: [5], blocks: 1, block_pools: [{ pool: 'Solo K', blocks: 1 }] },
      { feeds: [], payers: ['WhitePool'], nodes: [6], blocks: 0, block_pools: [] },
    ],
    pairs: [],
  };
  const s = section(page({ last: ev }), ev.epoch);
  const at = s.indexOf('### Feeds whose templates pay another pool');
  const part = s.slice(at, s.indexOf('###', at + 5));

  it('offers only a feed\'s largest node as a possible alias, and ignores other feeds\' smaller nodes', () => {
    expect(part).toContain('may be one pool under two names (a feed\'s label is ours): WhiteB pays WhitePool; Kpool pays Solo K.');
    // SigmaX's smaller node pays Pool O: not an alias of SigmaX, whose main templates pay Pool S
    expect(part).not.toContain('SigmaX pays Pool O');
  });

  it('still lists the observations as rows: the main node paying another feed\'s pool, and a smaller node', () => {
    const rows = part.split('\n').filter(l => l.startsWith('| ') && !l.startsWith('| Feed'));
    expect(rows.some(r => r.startsWith('| SigmaX | Pool S | 30,000 |'))).toBe(true);
    expect(rows.some(r => r.startsWith('| LuxQ | WhitePool | 17 |'))).toBe(true);
    // WhiteB is an alias candidate, not a feed paying another feed's pool
    expect(rows.some(r => r.startsWith('| WhiteB |'))).toBe(false);
  });
});

describe('sameName', () => {
  const feeds = ['PoolA', 'Pool B Solo', 'PoolB', 'Kpool'];
  it('takes a feed\'s label as its pool\'s name apart from case, spaces and punctuation', () => {
    expect(sameName('PoolA', 'Pool A', feeds)).toBe(true);
    expect(sameName('poola', 'POOL-A', feeds)).toBe(true);
    expect(sameName('Kpool', 'Solo K', feeds)).toBe(false);
    expect(sameName('PoolA', 'Pool D', feeds)).toBe(false);
  });
  it('or when one begins with the other, unless another feed has the pool\'s exact name', () => {
    expect(sameName('PoolA', 'Pool A Global', feeds)).toBe(true);
    expect(sameName('PoolA-eu', 'Pool A', ['PoolA-eu'])).toBe(true);
    // "PoolB" paying "Pool B Solo" while a "Pool B Solo" feed exists: another pool
    expect(sameName('PoolB', 'Pool B Solo', feeds)).toBe(false);
    expect(sameName('Pool B Solo', 'Pool B', feeds)).toBe(false);
  });
});

// --- the route ------------------------------------------------------------------------------------------------------
async function loadRoute(o: { evidence: () => Promise<unknown>; origin?: URL }) {
  vi.resetModules();
  const load = vi.fn(o.evidence);
  vi.doMock('../providersEvidence', () => ({ loadGuideEvidence: load }));
  vi.doMock('../forksShare', () => ({ siteOrigin: async () => o.origin }));
  const route = await import('../../app/llms/providers/route');
  const get = async () => {
    const res = await route.GET(new Request('http://internal:3000/llms/providers', { headers: { accept: 'application/json' } }));
    return { status: res.status, type: res.headers.get('content-type'), cache: res.headers.get('cache-control'), text: await res.text() };
  };
  return { get, load };
}

describe('GET /llms/providers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../providersEvidence');
    vi.doUnmock('../forksShare');
  });

  it('serves the page as plain text on the site\'s origin, whatever the client accepts', async () => {
    const { get } = await loadRoute({ evidence: async () => ({ last, current, current_epoch: E + 1 }), origin: new URL('https://example.org') });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.type).toBe('text/plain; charset=utf-8');
    expect(res.cache).toBe('public, max-age=60');
    expect(res.text).toBe(page());
    expect(res.text).not.toContain('internal:3000');
  });

  it('uses the request\'s origin without a configured one, and serves one epoch when only one is counted', async () => {
    const { get } = await loadRoute({ evidence: async () => ({ last, current: null, current_epoch: E + 1 }) });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.text).toContain('http://internal:3000/api/template-providers/evidence?epoch=last');
    expect(res.text).toContain('Nothing is counted for it yet');
  });

  it('says in words that there is nothing to state, with a status that isn\'t 200', async () => {
    const disabled = await (await loadRoute({ evidence: async () => null })).get();
    expect([disabled.status, disabled.type, disabled.cache]).toEqual([404, 'text/plain; charset=utf-8', 'no-store']);
    expect(disabled.text).toContain('This deployment serves no historical data');
    const empty = await (await loadRoute({ evidence: async () => ({ last: null, current: null, current_epoch: E + 1 }) })).get();
    expect(empty.status).toBe(404);
    expect(empty.text).toContain('Nothing is counted yet');
    const missing = Object.assign(new Error('relation "template_set_heights" does not exist'), { code: '42P01' });
    const pending = await (await loadRoute({ evidence: async () => { throw missing; } })).get();
    expect(pending.status).toBe(404);
    expect(pending.text).toContain('Nothing is counted yet');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const down = await (await loadRoute({ evidence: async () => { throw new Error('db down'); } })).get();
    expect([down.status, down.type]).toEqual([503, 'text/plain; charset=utf-8']);
    expect(down.text).toContain('could not be computed just now');
    expect(down.text).toContain('don\'t answer from memory');
    expect(down.text).not.toContain('db down');
  });
});
