/**
 * What the Template providers page, its link previews and its preview card derive from /api/template-providers
 * (lib/providersPage.ts): the epoch columns with their heights, the last full epoch, links, the chart's stack and
 * legend, one epoch's providers with the feeds each serves and the pools its templates pay, the words of the link
 * preview, and the card. Synthetic data (providersFixture.ts), run through the real derivation.
 */
import { describe, expect, it } from 'vitest';
import { GREY, MINER_COLOUR, OTHER_COLOUR, PALETTE, SEVERAL_PROVIDERS, type TemplateGroup } from '../templateProviders';
import {
  CARD_FEED_CHARS, CARD_NAME_CHARS, CARD_ROWS, PROVIDERS_DESCRIPTION, chartLegend, columnSegments, creatorList, epochColumns,
  epochDates, epochDescription, epochDetail, epochFirst, epochHeights, epochPath, epochTitle, lastFullEpoch, looksLikeAddress,
  CARD_REST_CHARS, CURRENT_MIN_BLOCKS, defaultEpoch, parseProvidersHeight, pct, poolColours, rowsByShare, providersCard, rangeOfEpoch, UNCOLLECTED_LABEL, UNPLACED_LABEL, type EpochColumn,
} from '../providersPage';
import { ADDRESS_NAME, FIRST, TIP, summary } from './providersFixture';

const data = summary();
const cols = epochColumns(data);
const [full, next, current] = cols;

const group = (o: Partial<TemplateGroup> & Pick<TemplateGroup, 'name' | 'n'>): TemplateGroup => ({
  colour: GREY, hatched: false, pools: [o.name], payers: [o.name], feeds: [`feed of ${o.name}`], kind: 'producer', creators: [], via: [], ...o,
});
const column = (groups: TemplateGroup[], o: Partial<EpochColumn> = {}): EpochColumn => ({
  first: FIRST, last: FIRST + 2015, complete: true, blocks: groups.reduce((s, g) => s + g.n, 0), title: '', groups, ...o,
});

describe('epochColumns', () => {
  it('one per epoch with its heights; the current epoch ends at our tip', () => {
    expect(data.columns.map(c => c.label)).toEqual(['907,200', '909,216', '911,232']);
    expect(cols.map(c => [c.first, c.last, c.complete, c.blocks])).toEqual([
      [FIRST, FIRST + 2015, true, 2016], [FIRST + 2016, FIRST + 4031, true, 2016], [FIRST + 4032, TIP, false, 300],
    ]);
    expect(epochColumns({ tip_height: null, columns: data.columns }).every(c => !c.complete)).toBe(true);
    // a label that isn't an epoch's first height is skipped, not guessed
    expect(epochColumns({ tip_height: TIP, columns: [{ ...data.columns[0], label: '907,201' }, { ...data.columns[0], label: 'later' }] })).toEqual([]);
  });

  it('opens on the last full epoch, or the only one there is', () => {
    expect(lastFullEpoch(cols)).toBe(next);
    expect(lastFullEpoch([current])).toBe(current);
    expect(lastFullEpoch([])).toBeNull();
  });

  it('opens on the current epoch once it has a day of blocks, else the last full one', () => {
    expect(current.blocks).toBeGreaterThanOrEqual(CURRENT_MIN_BLOCKS);
    expect(defaultEpoch(cols)).toBe(current);
    expect(defaultEpoch([full, next, { ...current, blocks: CURRENT_MIN_BLOCKS - 1 }])).toBe(next);
    expect(defaultEpoch([full, next])).toBe(next);
    expect(defaultEpoch([])).toBeNull();
  });
});

describe('links', () => {
  it('any height of an epoch is its link; the first height is the canonical one', () => {
    expect(parseProvidersHeight('977760')).toBe(977760);
    for (const s of ['', 'abc', '-1', '01', '1.5', '977760/x', '12345678901']) expect(parseProvidersHeight(s)).toBeNull();
    expect(epochFirst(977_760)).toBe(977_760);
    expect(epochFirst(979_775)).toBe(977_760);
    expect(epochPath(epochFirst(979_000))).toBe('/providers/977760');
  });

  it('finds the smallest range that has an epoch, counted from the newest column', () => {
    const many = Array.from({ length: 40 }, (_, i) => column([], { first: i * 2016 }));
    expect(rangeOfEpoch(39 * 2016, many)).toBe('6e');
    expect(rangeOfEpoch(34 * 2016, many)).toBe('6e');
    expect(rangeOfEpoch(33 * 2016, many)).toBe('26e');
    expect(rangeOfEpoch(14 * 2016, many)).toBe('26e');
    expect(rangeOfEpoch(13 * 2016, many)).toBe('all');
    expect(rangeOfEpoch(41 * 2016, many)).toBeNull();
    // the same answer from a narrower range's columns
    expect(rangeOfEpoch(34 * 2016, many.slice(-26))).toBe('6e');
  });
});

describe('numbers and words', () => {
  it('block share, heights and dates', () => {
    expect(pct(307, 2016)).toBe('15.2%');
    expect(pct(1, 2016)).toBe('<0.1%');
    expect(pct(2016, 2016)).toBe('100%');
    expect(pct(0, 2016)).toBe('0%');
    expect(pct(5, 0)).toBe('0%');
    expect(epochHeights(full)).toBe('blocks 907,200–909,215');
    expect(epochHeights(current)).toBe(`blocks 911,232–911,531 so far`);
    expect(epochDates(full.title)).toBe('2026-01-01 to 2026-01-14');
    expect(epochDates(current.title)).toMatch(/^2026-01-29 to 2026-01-\d\d$/);
    expect(epochDates('last 144 blocks')).toBe('');
  });
});

describe('the chart', () => {
  it('stacks every column in one order: coloured providers by the palette, other providers together, miner-built, unplaced', () => {
    const segs = columnSegments(full);
    expect(segs.map(s => s.kind)).toEqual(['provider', 'provider', 'miner', 'unplaced']);
    expect(segs.map(s => s.n)).toEqual([1500, 400, 40, 76]);                       // unplaced: not on our feeds + unidentified
    expect(segs.reduce((s, x) => s + x.n, 0)).toBe(full.blocks);
    expect(segs[0].hatched).toBe(true);                                              // its templates pay Pool A and Pool B
    expect(segs[3].groups.map(g => g.name)).toEqual(['not on our feeds', 'unidentified']);
    // a provider keeps its key (its colour) from column to column, and the stack keeps the palette's order
    const keys = cols.map(c => columnSegments(c).filter(s => s.kind === 'provider').map(s => s.key));
    for (const k of keys) expect(k).toEqual([...k].sort((a, b) => PALETTE.indexOf(a) - PALETTE.indexOf(b)));
    expect(keys[0][0]).toBe(keys[1][0]);
  });

  it('draws the providers without a colour as one band, whatever the order they come in', () => {
    const c = column([
      group({ name: 'Pool Q', n: 5 }), group({ name: 'unidentified', n: 2, kind: 'other', colour: OTHER_COLOUR }),
      group({ name: 'Pool R', n: 7, colour: PALETTE[3] }), group({ name: 'Miner-built', n: 4, kind: 'miner', colour: MINER_COLOUR }),
      group({ name: 'Pool S', n: 9, hatched: true }), group({ name: 'Pool T', n: 3, colour: PALETTE[1] }), group({ name: 'Pool U', n: 0 }),
    ]);
    expect(columnSegments(c).map(s => [s.kind, s.colour, s.n, s.hatched])).toEqual([
      ['provider', PALETTE[1], 3, false], ['provider', PALETTE[3], 7, false], ['others', GREY, 14, true],
      ['miner', MINER_COLOUR, 4, false], ['unplaced', OTHER_COLOUR, 2, false],
    ]);
  });

  it('lists only what the columns shown have, named as the API legend names the colour', () => {
    expect(chartLegend(cols, data.legend).map(l => l.name)).toEqual(['Pool A', 'Pool C', 'Pool B', 'miner-built', 'not on our feeds, unidentified']);
    // the middle epoch alone: no miner-built block, nothing unplaced, so neither is in the legend
    expect(chartLegend([next], data.legend).map(l => l.name)).toEqual(['Pool A', 'Pool C', 'Pool B']);
    expect(chartLegend([column([group({ name: 'Pool Q', n: 1 })])], data.legend).map(l => l.name)).toEqual(['other providers']);
    // unplaced legend names only the unplaced kinds present (including "several providers" when present)
    const sevOnly = column([group({ name: 'Pool A', n: 90, colour: PALETTE[0] }), group({ name: SEVERAL_PROVIDERS, n: 10, kind: 'other', colour: OTHER_COLOUR })]);
    expect(chartLegend([sevOnly], data.legend).map(l => l.name)).toEqual(['Pool A', SEVERAL_PROVIDERS]);
    const allUnplaced = column([
      group({ name: 'Pool A', n: 80, colour: PALETTE[0] }),
      group({ name: 'not on our feeds', n: 10, kind: 'other', colour: OTHER_COLOUR }),
      group({ name: SEVERAL_PROVIDERS, n: 5, kind: 'other', colour: OTHER_COLOUR }),
      group({ name: 'unidentified', n: 5, kind: 'other', colour: OTHER_COLOUR }),
    ]);
    expect(chartLegend([allUnplaced], data.legend).map(l => l.name)).toEqual(['Pool A', 'not on our feeds, several providers, unidentified']);
    expect(providersCard(allUnplaced, true).rest).toBe('not on our feeds 10.0% · several providers 5.0% · unidentified 5.0%');
  });
});

describe('one epoch', () => {
  it('each provider with its blocks, the feeds it serves and the pools its templates pay', () => {
    const d = epochDetail(full);
    expect(d.rows.map(r => [r.name, r.kind, r.blocks, r.share, r.feeds, r.pays, r.hatched])).toEqual([
      ['Pool A +1', 'producer', 1500, '74.4%', ['feed-a', 'feed-b', 'feed-b2'], ['Pool A', 'Pool B'], true],
      ['Pool C', 'producer', 400, '19.8%', ['feed-c'], ['Pool C'], false],
      ['Miner-built', 'miner', 40, '2.0%', [], [], false],
      ['not on our feeds', 'other', 60, '3.0%', [], [], false],
      ['unidentified', 'other', 16, '0.8%', [], [], false],
    ]);
    expect(d).toMatchObject({ providers: 2, feeds: 4, shared: 1 });
    expect(d.rows[0].width).toBe(1);
    expect(d.rows[1].width).toBeCloseTo(400 / 1500);
    expect(d.rows[2].via).toEqual(['Pool C']);
    // the next epoch: feed-a no longer matches, so Pool B's provider serves two feeds and pays one pool
    const n = epochDetail(next);
    expect(n.rows.map(r => [r.name, r.feeds, r.pays, r.hatched])).toEqual([
      ['Pool A', ['feed-a'], ['Pool A'], false], ['Pool B', ['feed-b', 'feed-b2'], ['Pool B'], false], ['Pool C', ['feed-c'], ['Pool C'], false],
    ]);
    expect(n).toMatchObject({ providers: 3, feeds: 4, shared: 1 });
    expect(new Set(n.rows.map(r => r.key)).size).toBe(3);
  });

  it('never names a template creator by an address', () => {
    expect(looksLikeAddress(ADDRESS_NAME)).toBe(true);
    for (const a of ['bc1qvh7gx76j6vlv64jvsc2vj75r3lxnmgygjx8mau', '1BoatSLRHtKNngkdXEeobR76b53LETtpyT', 'worker 3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy',
      '0014' + 'ab'.repeat(20), 'BC1Q' + 'A'.repeat(38)]) expect(looksLikeAddress(a)).toBe(true);
    for (const n of ['Miner X', 'Pool 1', 'unnamed (default tag)', 'farm-13', 'bc1 fan', 'deadbeef']) expect(looksLikeAddress(n)).toBe(false);
    expect(creatorList([['Miner X', 30], [ADDRESS_NAME, 10]])).toBe('Miner X 30, 1 named by an address');
    expect(creatorList([['M1', 9], ['M2', 5], ['M3', 1]], 2)).toBe('M1 9, M2 5, +1 more');
    expect(creatorList([])).toBe('');
    const miner = epochDetail(full).rows.find(r => r.kind === 'miner')!;
    expect(miner.creators).toBe('Miner X 30, 1 named by an address');
    expect(JSON.stringify([epochDetail(full), providersCard(full, false), epochDescription(full)])).not.toContain(ADDRESS_NAME);
  });
});

describe('link previews', () => {
  it('names the epoch and says which feeds one template provider serves', () => {
    expect(epochTitle(full)).toBe('Template providers · blocks 907,200–909,215 · stratum.work');
    expect(epochTitle(current)).toBe('Template providers · blocks 911,232–911,531 so far · stratum.work');
    expect(epochDescription(full)).toBe(
      'Blocks 907,200–909,215: 2 template providers with blocks serve 4 feeds. One template provider serves feed-a, feed-b, feed-b2 ' +
      '(74.4% of blocks). Modelled from identical transaction sets.');
    expect(epochDescription(current)).toMatch(/^Blocks 911,232–911,531 so far: 2 template providers with blocks serve 4 feeds\. /);
    const alone = column([group({ name: 'Pool Q', n: 10 })]);
    expect(epochDescription(alone)).toBe(
      'Blocks 907,200–909,215: 1 template provider with blocks serves 1 feed. None serves more than one of our feeds. Modelled from identical transaction sets.');
    const many = column(Array.from({ length: 5 }, (_, i) => group({ name: `Pool ${i}`, n: 50 - i, feeds: [`f${i}a`, `f${i}b`] })));
    expect(epochDescription(many)).toContain('One template provider serves f0a, f0b (20.8% of blocks); one serves f1a, f1b (20.4%); one serves f2a, f2b (20.0%); 2 more serve several feeds.');
  });

  it('uses the glossary\'s words, and none it avoids', () => {
    const text = [PROVIDERS_DESCRIPTION, epochDescription(full), epochDescription(next), epochTitle(full), JSON.stringify(providersCard(full, true))].join(' ');
    expect(text).not.toMatch(/upstream|suppl(y|ies)|collu|\bowns?\b|owner|independent|operator|backend|\bshares\b/i);
  });
});

describe('the preview card', () => {
  it('the epoch as a bar, and its providers with their block share and feeds', () => {
    const m = providersCard(full, false);
    expect(m.heights).toBe('blocks 907,200–909,215');
    expect(m.note).toBe('');
    expect(providersCard(next, true).note).toBe('last full epoch');
    expect(providersCard(current, false)).toMatchObject({ heights: 'blocks 911,232–911,531', note: 'so far' });
    expect(m.rows).toEqual([
      { name: 'Pool A +1', colour: PALETTE[0], hatched: true, share: '74.4%', feeds: 'feed-a, feed-b, feed-b2' },
      { name: 'Pool C', colour: PALETTE[1], hatched: false, share: '19.8%', feeds: 'feed-c' },
    ]);
    expect(m.rest).toBe('miner-built 2.0% · not on our feeds 3.0% · unidentified 0.8%');
    expect(m.bar.map(s => s.kind)).toEqual(['provider', 'provider', 'miner', 'unplaced']);
    expect(m.bar.reduce((s, x) => s + x.share, 0)).toBeCloseTo(1);
  });

  it('keeps a row for every provider that serves several feeds, lists by blocks, and counts what it leaves out', () => {
    const groups = Array.from({ length: 12 }, (_, i) => group({ name: `Pool ${String.fromCharCode(65 + i)}`, n: 120 - i * 10 }));
    groups[10] = { ...groups[10], feeds: ['feed-x', 'feed-y'] };                    // 11th by blocks, serves two feeds
    const m = providersCard(column(groups), true);
    expect(m.rows).toHaveLength(CARD_ROWS);
    expect(m.rows.map(r => r.name)).toEqual(['Pool A', 'Pool B', 'Pool C', 'Pool D', 'Pool E', 'Pool F', 'Pool G', 'Pool K']);
    expect(m.rows[7].feeds).toBe('feed-x, feed-y');
    expect(m.rest).toBe('4 more providers 16.7%');                                   // H, I, J, L: 50 + 40 + 30 + 10 of 780
  });

  it('fits long names and long feed lists on a line', () => {
    const feeds = Array.from({ length: 14 }, (_, i) => `feed-number-${i}`);
    const m = providersCard(column([group({ name: 'A pool with a very long name +3', n: 10, feeds })]), true);
    expect(m.rows[0].name.length).toBeLessThanOrEqual(CARD_NAME_CHARS);
    expect(m.rows[0].feeds.length).toBeLessThanOrEqual(CARD_FEED_CHARS);
    expect(m.rows[0].feeds).toMatch(/ \+\d+$/);
  });
});

describe('templates not collected', () => {
  // Pool C has a colour (it is a provider in other epochs) but none of our feeds' templates paid it in this one: its
  // blocks are "not on our feeds", with Pool X and Pool Y, which have no colour
  const legend = [{ name: 'Pool A', colour: PALETTE[0] }, { name: 'Pool C', colour: PALETTE[1] }, { name: 'Pool B', colour: PALETTE[2] },
    { name: 'miner-built templates', colour: MINER_COLOUR }, { name: 'others', colour: GREY }];
  const colours = poolColours(legend);
  const c = column([
    group({ name: 'Pool A', n: 50, colour: PALETTE[0] }), group({ name: 'Pool B', n: 20, colour: PALETTE[2] }),
    group({ name: 'not on our feeds', n: 40, kind: 'other', colour: OTHER_COLOUR, feeds: [], payers: [], via: [['Pool C', 30], ['Pool X', 8], ['Pool Y', 2]] }),
    group({ name: 'unidentified', n: 2, kind: 'other', colour: OTHER_COLOUR, feeds: [], payers: [] }),
  ]);

  it('the colours follow the legend\'s pools, palette colours only', () => {
    expect([...colours]).toEqual([['Pool A', PALETTE[0]], ['Pool C', PALETTE[1]], ['Pool B', PALETTE[2]]]);
  });

  it('draws a pool with a colour outlined where its colour sits in the stack; the rest stays one band; the total holds', () => {
    expect(columnSegments(c, colours).map(s => [s.kind, s.colour, s.n, s.pool ?? null])).toEqual([
      ['provider', PALETTE[0], 50, null], ['uncollected', PALETTE[1], 30, 'Pool C'], ['provider', PALETTE[2], 20, null],
      ['unplaced', OTHER_COLOUR, 12, null],
    ]);
    expect(columnSegments(c, colours).reduce((s, x) => s + x.n, 0)).toBe(c.blocks);
    // without the colours (or for a pool without one) nothing changes
    expect(columnSegments(c).map(s => [s.kind, s.n])).toEqual([['provider', 50], ['provider', 20], ['unplaced', 42]]);
  });

  it('names the outlined colour by its pool and adds one entry for the outline', () => {
    expect(chartLegend([c], legend).map(l => [l.kind, l.name])).toEqual([
      ['provider', 'Pool A'], ['provider', 'Pool C'], ['provider', 'Pool B'], ['uncollected', UNCOLLECTED_LABEL], ['unplaced', UNPLACED_LABEL],
    ]);
  });

  it('lists the pool by its blocks, never as a provider; "not on our feeds" keeps the other pools, last', () => {
    const d = epochDetail(c, colours);
    expect(d.rows.map(r => [r.kind, r.name, r.blocks])).toEqual([
      ['producer', 'Pool A', 50], ['uncollected', 'Pool C', 30], ['producer', 'Pool B', 20], ['other', 'not on our feeds', 10], ['other', 'unidentified', 2],
    ]);
    expect(d.rows[1]).toMatchObject({ feeds: [], pays: [], colour: PALETTE[1], share: pct(30, 112) });
    expect(d.rows[3].others).toBe('Pool X 8, Pool Y 2');
    expect(d.rows[4].others).toBeNull();
    expect([d.providers, d.feeds, d.shared]).toEqual([2, 2, 0]);
    expect(d.rows.reduce((s, r) => s + r.blocks, 0)).toBe(c.blocks);
  });

  it('by share, the pool among the providers; what is left stays last', () => {
    expect(rowsByShare([...epochDetail(c, colours).rows].reverse()).map(r => [r.name, r.blocks])).toEqual([
      ['Pool A', 50], ['Pool C', 30], ['Pool B', 20], ['not on our feeds', 10], ['unidentified', 2],
    ]);
  });

  it('the card: the pool outlined in the bar and named in the rest line, not as a provider row', () => {
    const m = providersCard(c, true, colours);
    expect(m.rows.map(r => r.name)).toEqual(['Pool A', 'Pool B']);
    expect(m.bar.map(s => s.kind)).toEqual(['provider', 'uncollected', 'provider', 'unplaced']);
    expect(m.rest).toBe(`Pool C (${UNCOLLECTED_LABEL}) 26.8% · not on our feeds 8.9% · unidentified 1.8%`);
  });

  it('gives a rest line too long for one line the last row\'s room', () => {
    const many = Array.from({ length: 12 }, (_, i) => group({ name: `Pool ${String.fromCharCode(65 + i)}`, n: 120 - i * 10 }));
    const gap = group({ name: 'not on our feeds', n: 300, kind: 'other', colour: OTHER_COLOUR, feeds: [], payers: [], via: [['Pool C', 290], ['Pool X', 10]] });
    const wide = column([...many.filter(g => g.name !== 'Pool C'), gap, group({ name: 'unidentified', n: 5, kind: 'other', colour: OTHER_COLOUR })]);
    const m = providersCard(wide, true, colours);
    expect(m.rows).toHaveLength(CARD_ROWS - 1);
    expect(m.rest.length).toBeGreaterThan(CARD_REST_CHARS);
    expect(m.rest).toMatch(/^4 more providers .* Pool C \(templates not collected\) /);
    expect(providersCard(column(many), true, colours).rows).toHaveLength(CARD_ROWS);   // nothing to name: all 8 rows
  });

  it('ranks an uncollected largest pool first with width 1 and omits "not on our feeds" when all pools are promoted', () => {
    const major = column([
      group({ name: 'Pool B', n: 400, colour: PALETTE[2] }),
      group({ name: 'Pool C', n: 200, colour: PALETTE[1] }),
      group({ name: 'not on our feeds', n: 647, kind: 'other', colour: OTHER_COLOUR, feeds: [], payers: [], via: [['Pool A', 647]] }),
    ]);
    const promoted = new Map([['Pool A', PALETTE[0]], ['Pool B', PALETTE[2]], ['Pool C', PALETTE[1]]]);
    const d = epochDetail(major, promoted);
    expect(d.rows.map(r => [r.kind, r.name, r.blocks, r.share])).toEqual([
      ['uncollected', 'Pool A', 647, pct(647, 1247)],
      ['producer', 'Pool B', 400, pct(400, 1247)],
      ['producer', 'Pool C', 200, pct(200, 1247)],
    ]);
    expect(d.rows[0].width).toBe(1);
    expect(d.rows[1].width).toBeCloseTo(400 / 647);
    expect(d.rows.some(r => r.name === 'not on our feeds')).toBe(false);
  });
});
