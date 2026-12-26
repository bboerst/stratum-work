/**
 * Template providers (lib/templateProviders.ts) from synthetic counts: the 80% threshold and the 5-set minimum, the
 * links (every pair at or above the bar, so a provider is never split by which partner a node overlaps most), connected components, a
 * pool's blocks going to the group of its node with the most sets, miner-built blocks (a pool's own template creators
 * excepted), "not on our feeds" and "unidentified", pies exact by height with each block's own epoch's groups,
 * colours and legend, and the output against the home page loader's shape rules. Empty templates are never counted
 * by the backend (backend/tests/test_template_sets.py), so nothing here sees them.
 */
import { describe, expect, it } from 'vitest';
import {
  blockProviders, deriveTemplateProviders, DEFAULT_PIE_BLOCKS, feedProviders, groupEpoch, groupEpochs, nodeKey,
  operatorOfGroups, placeBlock, wilsonLower95, EPOCH_BLOCKS, GREY, MINER_COLOUR, OTHER_COLOUR, PALETTE,
  SEVERAL_PROVIDERS, NOT_ON_FEEDS, UNIDENTIFIED,
  type BlockRow, type NodeRow, type PairRow, type ProviderInputs, type TemplateGroup,
} from '../templateProviders';
import { NEVER_FOREIGN_POOLS } from '../foreignCoinbase';

const node = (feed: string, pool_id: number | null, sets: number, templates = sets, epoch = 0): NodeRow =>
  ({ epoch, feed, pool_id, sets, templates });
const pair = (a: [string, number | null], b: [string, number | null], shared: number, epoch = 0): PairRow =>
  ({ epoch, feed_a: a[0], pool_a: a[1], feed_b: b[0], pool_b: b[1], shared });
const groupsOf = (g: ReturnType<typeof groupEpoch>) => g.groups.map(x => x.members.map(m => m.replace('\u0000', '|')).sort()).sort();

describe('groupEpoch', () => {
  it('links two nodes at 80% of the smaller node\'s sets, not below', () => {
    const nodes = [node('feed-1', 1, 10), node('feed-2', 2, 20)];
    expect(groupsOf(groupEpoch(nodes, [pair(['feed-1', 1], ['feed-2', 2], 8)]))).toEqual([['feed-1|1', 'feed-2|2']]);
    expect(groupsOf(groupEpoch(nodes, [pair(['feed-1', 1], ['feed-2', 2], 7)]))).toEqual([['feed-1|1'], ['feed-2|2']]);
  });

  it('needs at least 5 sets on both nodes', () => {
    const nodes = [node('feed-1', 1, 4), node('feed-2', 2, 4)];
    expect(groupsOf(groupEpoch(nodes, [pair(['feed-1', 1], ['feed-2', 2], 4)]))).toEqual([['feed-1|1'], ['feed-2|2']]);
    const five = [node('feed-1', 1, 5), node('feed-2', 2, 5)];
    expect(groupsOf(groupEpoch(five, [pair(['feed-1', 1], ['feed-2', 2], 4)]))).toEqual([['feed-1|1', 'feed-2|2']]);
  });

  it('links every pair at or above the bar, so one provider isn\'t split by each node\'s closest partner', () => {
    // one provider of four feeds, all at r = 1.0 (production, epoch 445): p1 and q1 overlap each other most, p2 and q2
    // too, and p1 / p2 a little less; the four are one group
    const nodes = [node('p1', 1, 100), node('q1', 2, 100), node('p2', 3, 100), node('q2', 4, 100)];
    const pairs = [pair(['p1', 1], ['q1', 2], 100), pair(['p2', 3], ['q2', 4], 100), pair(['p1', 1], ['p2', 3], 99)];
    expect(groupsOf(groupEpoch(nodes, pairs))).toEqual([['p1|1', 'p2|3', 'q1|2', 'q2|4']]);
  });

  it('a feed that alternates between two providers joins neither: each holds only part of its sets', () => {
    // c gets half its sets from A and half from B: r 0.5 with each, below the bar
    const nodes = [node('a1', 1, 100), node('a2', 2, 100), node('b1', 3, 100), node('b2', 4, 100), node('c', 5, 20)];
    const pairs = [pair(['a1', 1], ['a2', 2], 100), pair(['b1', 3], ['b2', 4], 100),
      pair(['a1', 1], ['c', 5], 10), pair(['b1', 3], ['c', 5], 10)];
    expect(groupsOf(groupEpoch(nodes, pairs))).toEqual([['a1|1', 'a2|2'], ['b1|3', 'b2|4'], ['c|5']]);
  });

  it('groups are connected components of those links', () => {
    // p -> q, r -> q, s -> r: one provider of four
    const nodes = [node('p', 1, 10), node('q', 2, 10), node('r', 3, 10), node('s', 4, 10)];
    const g = groupEpoch(nodes, [pair(['p', 1], ['q', 2], 10), pair(['q', 2], ['r', 3], 10), pair(['r', 3], ['s', 4], 10)]);
    expect(groupsOf(g)).toEqual([['p|1', 'q|2', 'r|3', 's|4']]);
    expect(g.groups[0].payers).toEqual([1, 2, 3, 4]);
  });

  it('an unidentified payer is a node of its own and never a payer', () => {
    const g = groupEpoch([node('feed-1', 1, 10), node('feed-1', null, 10)], [pair(['feed-1', null], ['feed-1', 1], 10)]);
    expect(groupsOf(g)).toEqual([['feed-1|', 'feed-1|1']]);
    expect(g.groups[0].payers).toEqual([1]);
    expect(g.groups[0].feeds).toEqual(['feed-1']);
  });

  it('a group lists only the feeds it is the provider of, not a feed\'s small node in it', () => {
    // feed L mostly pays pool 2 (its own provider); 17 of its sets pay pool 1 and are pool 1's: that node joins A's group
    const g = groupEpoch([node('A', 1, 100), node('L', 2, 100), node('L', 1, 17)], [pair(['A', 1], ['L', 1], 17)]);
    expect(groupsOf(g)).toEqual([['A|1', 'L|1'], ['L|2']]);
    expect(g.groups[g.groupOf.get(nodeKey('A', 1))!].feeds).toEqual(['A']);
    expect(g.groups[g.groupOf.get(nodeKey('L', 2))!].feeds).toEqual(['L']);
    expect(g.groups[g.groupOf.get(nodeKey('A', 1))!].payers).toEqual([1]);
  });

  it('a pool\'s blocks go to its node with the most sets', () => {
    // pool 1 is paid on feed-1 (provider of its own) and, a little, on feed-2 (with pool 2)
    const g = groupEpoch([node('feed-1', 1, 50), node('feed-2', 1, 10), node('feed-2', 2, 40)],
      [pair(['feed-2', 1], ['feed-2', 2], 10)]);
    expect(g.ownerOf.get(1)).toBe(g.groupOf.get(nodeKey('feed-1', 1)));
    expect(g.ownerOf.get(2)).toBe(g.groupOf.get(nodeKey('feed-2', 2)));
  });
});

const NAMES = new Map([[1, 'Pool A'], [2, 'Pool B'], [3, 'Pool C'], [4, 'Pool D'], [9, 'Pool Z']]);
let hb = 0;
const blk = (height: number, pool_id: number | null, creator: string | null = null): BlockRow =>
  ({ height, pool_id, pool: pool_id === null ? 'Unknown' : NAMES.get(pool_id) ?? null, creator, time_ms: 1_700_000_000_000 + (hb++) * 600_000 });

/** Two epochs: in E0, pools A and B share one provider (feed-a, feed-b); C alone; in E1, A and B apart. */
const E0 = 450, E1 = 451;
const inputs = (blocks: BlockRow[], o: Partial<ProviderInputs> = {}): ProviderInputs => ({
  counted: [{ epoch: E0, heights: 2016 }, { epoch: E1, heights: 100 }],
  nodes: [node('feed-a', 1, 100, 200, E0), node('feed-b', 2, 100, 100, E0), node('feed-c', 3, 50, 50, E0),
    node('feed-a', 1, 100, 100, E1), node('feed-b', 2, 100, 100, E1), node('feed-c', 3, 50, 50, E1)],
  pairs: [pair(['feed-a', 1], ['feed-b', 2], 95, E0), pair(['feed-a', 1], ['feed-b', 2], 10, E1)],
  blocks, poolNames: NAMES, ...o,
});
const h0 = E0 * EPOCH_BLOCKS, h1 = E1 * EPOCH_BLOCKS;
const byName = (gs: TemplateGroup[]) => Object.fromEntries(gs.map(g => [g.name, g]));

describe('deriveTemplateProviders', () => {
  it('returns null with nothing counted', () => {
    expect(deriveTemplateProviders({ ...inputs([]), counted: [] })).toBeNull();
  });

  it('columns per counted epoch (no "now" column); groups, payers, hatching, other kinds', () => {
    const blocks = [blk(h0 + 1, 1), blk(h0 + 2, 2), blk(h0 + 3, 1), blk(h0 + 4, 3), blk(h0 + 5, 9), blk(h0 + 6, null),
      blk(h1 + 1, 1), blk(h1 + 2, 2)];
    const r = deriveTemplateProviders(inputs(blocks))!;
    expect(r.columns.map(c => c.label)).toEqual(['907,200', '909,216']);
    expect(r.columns[0].title).toMatch(/^blocks 907,200–909,215 \(to 907,206 so far\), \d{4}-\d\d-\d\d to /);
    const c0 = byName(r.columns[0].groups);
    expect(c0['Pool A +1']).toMatchObject({ n: 3, pools: ['Pool A', 'Pool B'], payers: ['Pool A', 'Pool B'], feeds: ['feed-a', 'feed-b'], hatched: true, kind: 'producer' });
    expect(c0['Pool C']).toMatchObject({ n: 1, hatched: false, feeds: ['feed-c'] });
    // its blocks by pool (the pools whose templates we didn't collect); an unidentified block has no pool to list
    expect(c0['not on our feeds']).toMatchObject({ n: 1, kind: 'other', colour: OTHER_COLOUR, feeds: [], payers: [], via: [['Pool Z', 1]] });
    expect(c0['unidentified']).toMatchObject({ n: 1, kind: 'other', via: [] });
    expect(r.columns[0].tot).toBe(6);
    expect(r.columns[0].groups.slice(-2).every(g => g.kind === 'other')).toBe(true);   // other last
    const c1 = byName(r.columns[1].groups);
    expect(Object.keys(c1).sort()).toEqual(['Pool A', 'Pool B']);                     // apart in E1
    expect(r.tip_height).toBe(h1 + 2);
    expect(r.heights_counted).toBe(2116);
  });

  it('miner-built blocks are their own kind, a pool\'s own template creators excepted', () => {
    const blocks = [blk(h0 + 1, 3, 'miner-x'), blk(h0 + 2, 3, 'miner-x'), blk(h0 + 3, 3, 'miner-y'), blk(h0 + 4, 3, 'OWN-1')];
    const r = deriveTemplateProviders(inputs(blocks, { ownCreatorPrefixes: ['OWN'] }))!;
    const all = byName(r.pies[4].groups);
    expect(all['Miner-built']).toMatchObject({ n: 3, kind: 'miner', colour: MINER_COLOUR, creators: [['miner-x', 2], ['miner-y', 1]], via: [['Pool C', 3]] });
    expect(all['Pool C'].n).toBe(1);
    const none = byName(deriveTemplateProviders(inputs(blocks))!.pies[4].groups);
    expect(none['Miner-built'].n).toBe(4);                                            // no prefixes: every creator
  });

  it('pies are exact by height and count each block with its own epoch\'s groups', () => {
    // 150 blocks: 140 at the end of E0 (A and B together), 10 in E1 (apart)
    const blocks = [...Array.from({ length: 140 }, (_, i) => blk(h1 - 140 + i, i % 2 ? 1 : 2)),
      ...Array.from({ length: 10 }, (_, i) => blk(h1 + i, 2))];
    const r = deriveTemplateProviders(inputs(blocks))!;
    expect(r.pies.map(p => p.label)).toEqual(['144 blocks', '2,016 blocks', '12,096 blocks', '52,416 blocks', 'All']);
    const p144 = r.pies[0];
    expect(p144.tot).toBe(144);
    const g = byName(p144.groups);
    // E0's shared group is one slice (its identity: Pool A, tied with B and first by name), E1's Pool B another
    expect(g['Pool A +1']).toMatchObject({ n: 134, pools: ['Pool A', 'Pool B'], hatched: true });   // 134 of E0's 140
    expect(g['Pool B']).toMatchObject({ n: 10, hatched: false, payers: ['Pool B'] });
    expect(g['Pool A +1'].colour).toBe(PALETTE[0]);
    expect(g['Pool B'].colour).toBe(PALETTE[1]);
    expect(r.pies[4].tot).toBe(150);
    expect(r.pies[0].groups.reduce((s, x) => s + x.n, 0)).toBe(144);
    // each pie names the heights it covers: a trailing window ending at the tip
    expect([p144.from_height, p144.to_height]).toEqual([h1 + 9 - 143, h1 + 9]);
    expect([r.pies[1].from_height, r.pies[1].to_height]).toEqual([h1 - 140, h1 + 9]);
    expect([r.pies[4].from_height, r.pies[4].to_height]).toEqual([h1 - 140, h1 + 9]);
  });

  it('a block above the last counted epoch uses its groups; uncounted epochs below are left out', () => {
    const counted = [{ epoch: E0, heights: 10 }];
    const blocks = [blk(h0 - 5, 1), blk(h0 + 1, 1), blk(h1 + 3, 2)];
    const r = deriveTemplateProviders(inputs(blocks, { counted }))!;
    expect(r.from_height).toBe(h0 + 1);
    expect(r.pies[4].tot).toBe(2);
    expect(r.pies[4].groups.map(g => [g.name, g.n])).toEqual([['Pool A +1', 2]]);
    // the tip's epoch isn't counted yet: its column groups its block with the last counted epoch's (B with A)
    expect(r.columns.map(c => c.label)).toEqual(['907,200', '909,216']);
    expect(r.columns[1].title).toMatch(/^blocks 909,216–911,231 \(to 909,219 so far\), /);
    expect(r.columns[1].groups.map(g => [g.name, g.n])).toEqual([['Pool B +1', 1]]);
  });

  it('colours the top 8 lead pools, the rest grey', () => {
    // ten pools, each alone on its own feed, pool k with k blocks
    const ids = Array.from({ length: 10 }, (_, i) => 101 + i);
    const names = new Map(ids.map(id => [id, `P${id}`]));
    const blocks = ids.flatMap((id, i) => Array.from({ length: i + 1 }, () => ({ ...blk(h0, id), pool: `P${id}` })))
      .map((b, i) => ({ ...b, height: h0 + i }));
    const r = deriveTemplateProviders({
      counted: [{ epoch: E0, heights: 2016 }], pairs: [], blocks, poolNames: names,
      nodes: ids.map(id => node(`feed-${id}`, id, 10, 10, E0)),
    })!;
    const col = byName(r.columns[0].groups);
    expect(col['P110'].colour).toBe(PALETTE[0]);
    expect(col['P103'].colour).toBe(PALETTE[7]);
    expect(col['P102'].colour).toBe(GREY);
    expect(r.legend.map(l => l.name)).toEqual(['P110', 'P109', 'P108', 'P107', 'P106', 'P105', 'P104', 'P103', 'miner-built templates', 'others']);
  });

  it('orders the legend by the 2,016-block pie, not the 144-block one', () => {
    // one epoch, two pools on their own feeds: A leads over the last 2,016 blocks (744 to 400), B over the last 144
    // (100 to 44)
    const names = new Map([[1, 'Pool A'], [2, 'Pool B']]);
    const pools = [...Array(700).fill(1), ...Array(300).fill(2), ...Array(44).fill(1), ...Array(100).fill(2)];
    const blocks = pools.map((id, i) => ({ ...blk(h0 + i, id), pool: names.get(id)! }));
    const r = deriveTemplateProviders({
      counted: [{ epoch: E0, heights: 2016 }], pairs: [], blocks, poolNames: names,
      nodes: [node('feed-a', 1, 10, 10, E0), node('feed-b', 2, 10, 10, E0)],
    })!;
    expect(DEFAULT_PIE_BLOCKS).toBe(2016);
    const share = (label: string) => r.pies.find(p => p.label === label)!.groups.map(g => [g.name, g.n]);
    expect(share('144 blocks')).toEqual([['Pool B', 100], ['Pool A', 44]]);
    expect(share('2,016 blocks')).toEqual([['Pool A', 744], ['Pool B', 400]]);
    expect(r.legend.map(l => l.name)).toEqual(['Pool A', 'Pool B', 'miner-built templates', 'others']);
  });

  it('matches the home page loader\'s shape rules', () => {
    const blocks = [blk(h0 + 1, 1), blk(h0 + 2, 3, 'miner-x'), blk(h0 + 3, 9), blk(h1 + 1, 2)];
    const r = JSON.parse(JSON.stringify(deriveTemplateProviders(inputs(blocks))));
    checkShape(r);
  });

  it('credits a block to the provider whose (feed, pool paid) node carried its exact transaction set', () => {
    // Pool A has two separate providers in E0: FrontA (900 sets, largest -> ownerOf) and OwnA (700 sets).
    // MultiFeed has two nodes: (MultiFeed, Pool A) in FrontA (600 sets) and (MultiFeed, Pool C) in OwnC (200 sets).
    const nodes = [
      node('FrontA', 1, 900, 900, E0),
      node('OwnA', 1, 700, 700, E0),
      node('MultiFeed', 1, 600, 600, E0),
      node('MultiFeed', 3, 200, 200, E0),
      node('OwnC', 3, 500, 500, E0),
      node('SmallFeed', 2, 3, 3, E0),   // below SETS_MIN (5): ignored for match credit
    ];
    const pairs = [
      pair(['FrontA', 1], ['MultiFeed', 1], 580, E0),
      pair(['OwnC', 3], ['MultiFeed', 3], 195, E0),
    ];
    const blocks = [
      blk(h0 + 1, 1),                // matched OwnA -> credits OwnA (not FrontA!)
      blk(h0 + 2, 1),                // unmatched -> falls back to ownerOf (FrontA)
      blk(h0 + 3, 3),                // matched (MultiFeed, Pool C) -> credits OwnC (not MultiFeed's larger FrontA node!)
      blk(h0 + 4, 1),                // matched both OwnA and OwnC -> restricts to matched group paying Pool A (OwnA)
      blk(h0 + 5, 1),                // matched FrontA + OwnA -> picks matched group paying Pool A with most sets (FrontA)
      blk(h0 + 6, 9),                // matched OwnC + FrontA (neither pays Pool Z) -> SEVERAL_PROVIDERS
      blk(h0 + 7, null),             // unidentified block matched OwnC -> credits OwnC, never named "unidentified"
      blk(h0 + 8, 1),                // matched only SmallFeed (< SETS_MIN) -> falls back to ownerOf (FrontA)
      blk(h0 + 9, 3, 'miner-x'),     // miner-built stays miner-built even with a match
      blk(h0 + 10, 9),               // cross-pool single match on OwnC -> credits OwnC, keeps coinbase pool Pool Z
    ];
    const blockMatches = new Map([
      [h0 + 1, [nodeKey('OwnA', 1)]],
      [h0 + 3, [nodeKey('MultiFeed', 3)]],
      [h0 + 4, [nodeKey('OwnA', 1), nodeKey('OwnC', 3)]],
      [h0 + 5, [nodeKey('FrontA', 1), nodeKey('OwnA', 1)]],
      [h0 + 6, [nodeKey('FrontA', 1), nodeKey('OwnC', 3)]],
      [h0 + 7, [nodeKey('OwnC', 3)]],
      [h0 + 8, [nodeKey('SmallFeed', 2)]],
      [h0 + 9, [nodeKey('OwnC', 3)]],
      [h0 + 10, [nodeKey('OwnC', 3)]],
    ]);
    const g = groupEpoch(nodes, pairs);
    const gFrontA = g.groupOf.get(nodeKey('FrontA', 1))!;
    const gOwnA = g.groupOf.get(nodeKey('OwnA', 1))!;
    const gOwnC = g.groupOf.get(nodeKey('OwnC', 3))!;
    expect(gFrontA).not.toBe(gOwnA);

    expect(placeBlock(blocks[0], g, [], blockMatches.get(h0 + 1))).toEqual({ kind: 'producer', group: gOwnA });
    expect(placeBlock(blocks[1], g, [], blockMatches.get(h0 + 2))).toEqual({ kind: 'producer', group: gFrontA });
    expect(placeBlock(blocks[2], g, [], blockMatches.get(h0 + 3))).toEqual({ kind: 'producer', group: gOwnC });
    expect(placeBlock(blocks[3], g, [], blockMatches.get(h0 + 4))).toEqual({ kind: 'producer', group: gOwnA });
    expect(placeBlock(blocks[4], g, [], blockMatches.get(h0 + 5))).toEqual({ kind: 'producer', group: gFrontA });
    expect(placeBlock(blocks[5], g, [], blockMatches.get(h0 + 6))).toEqual({ kind: 'other', name: SEVERAL_PROVIDERS });
    expect(placeBlock(blocks[6], g, [], blockMatches.get(h0 + 7))).toEqual({ kind: 'producer', group: gOwnC });
    expect(placeBlock(blocks[7], g, [], blockMatches.get(h0 + 8))).toEqual({ kind: 'producer', group: gFrontA });
    expect(placeBlock(blocks[8], g, [], blockMatches.get(h0 + 9))).toEqual({ kind: 'miner' });
    expect(placeBlock(blocks[9], g, [], blockMatches.get(h0 + 10))).toEqual({ kind: 'producer', group: gOwnC });

    const r = deriveTemplateProviders({
      counted: [{ epoch: E0, heights: 2016 }],
      nodes, pairs, blocks, poolNames: NAMES, blockMatches,
    })!;
    const col = r.columns[0];
    expect(col.tot).toBe(10);
    const frontGroup = col.groups.find(x => x.kind === 'producer' && x.feeds.includes('FrontA'))!;
    const ownGroup = col.groups.find(x => x.kind === 'producer' && x.feeds.includes('OwnA'))!;
    const cGroup = col.groups.find(x => x.kind === 'producer' && x.feeds.includes('OwnC'))!;
    const sevGroup = col.groups.find(x => x.kind === 'other' && x.name === SEVERAL_PROVIDERS)!;
    const minerGroup = col.groups.find(x => x.kind === 'miner')!;

    expect(frontGroup).toMatchObject({ name: 'Pool A', n: 3, pools: ['Pool A'], pool_n: [3] });
    expect(ownGroup).toMatchObject({ name: 'Pool A', n: 2, pools: ['Pool A'], pool_n: [2] });
    // OwnC got 1 Pool C block, 1 Unknown block, and 1 cross-pool Pool Z block; named by its payer Pool C
    expect(cGroup.name).toBe('Pool C');
    expect(cGroup.n).toBe(3);
    expect(cGroup.pools).toEqual(expect.arrayContaining(['Pool C', 'Pool Z', 'Unknown']));
    expect(sevGroup).toMatchObject({ n: 1, via: [['Pool Z', 1]] });
    expect(minerGroup).toMatchObject({ n: 1 });
    expect(col.groups.reduce((s, x) => s + x.n, 0)).toBe(10);
  });

  it('never names a producer group "unidentified" or steals a cross-pool name when it only matched unidentified/other-pool blocks', () => {
    const nodes = [node('feed-a', 1, 50, 50, E0)];
    const blocks = [{ ...blk(h0 + 1, null), pool: null }, blk(h0 + 2, 9)];
    const blockMatches = new Map([[h0 + 1, [nodeKey('feed-a', 1)]], [h0 + 2, [nodeKey('feed-a', 1)]]]);
    const r = deriveTemplateProviders({
      counted: [{ epoch: E0, heights: 2016 }], nodes, pairs: [], blocks, poolNames: NAMES, blockMatches,
    })!;
    expect(r.columns[0].groups).toHaveLength(1);
    expect(r.columns[0].groups[0]).toMatchObject({
      name: 'Pool A', n: 2, payers: ['Pool A'], feeds: ['feed-a'], kind: 'producer',
    });
    expect(r.columns[0].groups[0].pools).toEqual(expect.arrayContaining(['Pool Z', UNIDENTIFIED]));
    expect(NOT_ON_FEEDS).toBe('not on our feeds');
  });

  it('tracks proven/tiebreak/by_name coverage, joins operators via zero-block bridging groups, and detects partial sharing above chance', () => {
    // Wilson 95% lower bound separates chance matches (<= 2.4%) from partial sharing (> 5%)
    expect(wilsonLower95(0, 100)).toBe(0);
    expect(wilsonLower95(12, 508)).toBeLessThan(0.05);     // 2.36%: control-level, not flagged
    expect(wilsonLower95(3, 168)).toBeLessThan(0.05);      // 1.79%: control-level, not flagged
    expect(wilsonLower95(35, 402)).toBeGreaterThan(0.05);  // 8.71%: flagged
    expect(wilsonLower95(12, 67)).toBeGreaterThan(0.05);   // 17.91%: flagged

    // Zero-block bridging group links two block-bearing providers into one operator; marketplace payer stays apart
    const mpName = [...NEVER_FOREIGN_POOLS][0];
    const opNames = new Map([[1, 'Pool A'], [2, 'Pool B'], [3, 'Pool C'], [4, mpName]]);
    const opNodes = [
      node('fA', 1, 100, 100, E0),
      node('fBridge', 1, 50, 50, E0), node('fBridge', 2, 50, 50, E0), // one provider paying Pool A and Pool B
      node('fB', 2, 100, 100, E0),
      node('fC', 3, 100, 100, E0), node('fC', 4, 20, 20, E0),
      node('fM', 4, 50, 50, E0),
    ];
    const opPairs = [
      pair(['fBridge', 1], ['fBridge', 2], 50, E0),
      pair(['fC', 3], ['fC', 4], 20, E0),
    ];
    const eg = groupEpoch(opNodes, opPairs);
    const ops = operatorOfGroups(eg, opNames);
    expect(ops.get(eg.groupOf.get(nodeKey('fA', 1))!)).toBe(ops.get(eg.groupOf.get(nodeKey('fB', 2))!));
    // fC and fM both pay the marketplace pool, so they stay separate operators
    expect(ops.get(eg.groupOf.get(nodeKey('fC', 3))!)).not.toBe(ops.get(eg.groupOf.get(nodeKey('fM', 4))!));

    // Three separate operators: Op0 (Pool A, 60 blocks), Op1 (Pool B, 60 blocks), Op2 (Pool C, 60 blocks).
    // Op0's blocks: 10 match BOTH fA and fB (tiebreak -> Op0; 10/60 = 16.7%, lower95 > 5% -> flags pair {Op0, Op1}!),
    // 1 matches BOTH fA and fC (1/60 = 1.7%, below chance -> does NOT flag {Op0, Op2}!),
    // 40 match fA alone (proven), 9 unmatched (by_name).
    const pNodes = [node('fA', 1, 200, 200, E0), node('fB', 2, 200, 200, E0), node('fC', 3, 200, 200, E0)];
    const pBlocks: BlockRow[] = [];
    const blockMatches = new Map<number, string[]>();
    let hh = h0;
    for (let i = 0; i < 60; i++, hh++) {
      pBlocks.push(blk(hh, 1));
      if (i < 10) blockMatches.set(hh, [nodeKey('fA', 1), nodeKey('fB', 2)]);
      else if (i === 10) blockMatches.set(hh, [nodeKey('fA', 1), nodeKey('fC', 3)]);
      else if (i < 51) blockMatches.set(hh, [nodeKey('fA', 1)]);
    }
    for (let i = 0; i < 60; i++, hh++) {
      pBlocks.push(blk(hh, 2));
      blockMatches.set(hh, [nodeKey('fB', 2)]);
    }
    for (let i = 0; i < 60; i++, hh++) {
      pBlocks.push(blk(hh, 3));
      blockMatches.set(hh, [nodeKey('fC', 3)]);
    }
    const res = deriveTemplateProviders({
      counted: [{ epoch: E0, heights: 2016 }],
      nodes: pNodes, pairs: [], blocks: pBlocks, poolNames: NAMES, blockMatches,
    })!;
    const col0 = res.columns[0];
    expect(col0.tot).toBe(180);
    expect(col0.proven).toBe(160);      // 40 on A + 60 on B + 60 on C
    expect(col0.tiebreak).toBe(11);     // 10 (A+B) + 1 (A+C)
    expect(col0.by_name).toBe(9);       // 9 unmatched on A
    expect(col0.proven! + col0.tiebreak! + col0.by_name!).toBe(col0.tot);
    const opOf = (poolName: string) => col0.groups.find(g => g.name === poolName)!.op!;
    expect(col0.groups.find(g => g.name === 'Pool A')!.proven_n).toBe(40);
    const pairAB = [opOf('Pool A'), opOf('Pool B')].sort((a, b) => a - b);
    expect(col0.partial_pairs).toEqual([pairAB]);
  });

  it('derives uncollected_since from last_height + 1 for any prior counted template (including mid-epoch and < SETS_MIN), updating across recovery', () => {
    const E2 = E0 + 2, E3 = E0 + 3, E4 = E0 + 4;
    const h2 = E2 * EPOCH_BLOCKS, h3 = E3 * EPOCH_BLOCKS, h4 = E4 * EPOCH_BLOCKS;
    const withH = (feed: string, pool_id: number, sets: number, epoch: number, last_height: number): NodeRow =>
      ({ epoch, feed, pool_id, sets, templates: sets, last_height });
    const res = deriveTemplateProviders({
      counted: [
        { epoch: E0, heights: 2016 },
        { epoch: E1, heights: 2016 },
        { epoch: E2, heights: 2016 },
        { epoch: E3, heights: 2016 },
        { epoch: E4, heights: 2016 },
      ],
      nodes: [
        // E0: Pool A through end, Pool C through mid-epoch h0 + 1500, Pool D through h0 + 100
        withH('feed-a', 1, 100, E0, h0 + 2015),
        withH('feed-c', 3, 50, E0, h0 + 1500),
        withH('feed-d', 4, 20, E0, h0 + 100),
        // E1: Pool C absent; Pool D has only 3 sets (< SETS_MIN) at mid-epoch height h1 + 888 (ownerOf still credits it)
        withH('feed-a', 1, 100, E1, h1 + 2015),
        withH('feed-d', 4, 3, E1, h1 + 888),
        // E2: both Pool C and Pool D absent -> Pool D must report E1's h1 + 889, never E0's h0 + 101
        withH('feed-a', 1, 100, E2, h2 + 2015),
        // E3: Pool C returns through mid-epoch h3 + 1800
        withH('feed-a', 1, 100, E3, h3 + 2015),
        withH('feed-c', 3, 40, E3, h3 + 1800),
        // E4: Pool C drops again
        withH('feed-a', 1, 100, E4, h4 + 2015),
      ],
      pairs: [],
      blocks: [
        blk(h0 + 1, 1), blk(h0 + 2, 3), blk(h0 + 3, 4),
        blk(h1 + 1, 1), blk(h1 + 2, 3), blk(h1 + 3, 4), blk(h1 + 4, 9),
        blk(h2 + 1, 1), blk(h2 + 2, 3), blk(h2 + 3, 4),
        blk(h3 + 1, 1), blk(h3 + 2, 3),
        blk(h4 + 1, 1), blk(h4 + 2, 3),
      ],
      poolNames: NAMES,
    })!;
    // E0: all collected -> omitted
    expect(res.columns[0].uncollected_since).toBeUndefined();
    // E1: Pool C dropped (mid-epoch h0 + 1500 -> h0 + 1501); Pool D still collected (< SETS_MIN); Pool Z never collected
    expect(res.columns[1].uncollected_since).toEqual({ 'Pool C': h0 + 1501 });
    // E2: Pool C keeps h0 + 1501; Pool D (which had 3 sets < SETS_MIN in E1) reports E1's h1 + 889 (NOT E0's h0 + 101!)
    expect(res.columns[2].uncollected_since).toEqual({ 'Pool C': h0 + 1501, 'Pool D': h1 + 889 });
    // E3: Pool C back on feeds -> omitted
    expect(res.columns[3].uncollected_since).toBeUndefined();
    // E4: Pool C dropped a second time -> updated to h3 + 1801
    expect(res.columns[4].uncollected_since).toEqual({ 'Pool C': h3 + 1801 });

    // Specific mid-epoch height check: 981,088 -> 981,089 (epoch 486 = 979,776..981,791)
    const midEpoch = 486;
    const midNext = 487;
    const midRes = deriveTemplateProviders({
      counted: [{ epoch: midEpoch, heights: 2016 }, { epoch: midNext, heights: 2016 }],
      nodes: [
        withH('feed-a', 1, 100, midEpoch, midEpoch * EPOCH_BLOCKS + 2015),
        withH('feed-c', 3, 3, midEpoch, 981_088),
        withH('feed-a', 1, 100, midNext, midNext * EPOCH_BLOCKS + 2015),
      ],
      pairs: [],
      blocks: [
        blk(midEpoch * EPOCH_BLOCKS + 1, 1),
        blk(midEpoch * EPOCH_BLOCKS + 2, 3),
        blk(midNext * EPOCH_BLOCKS + 1, 1),
        blk(midNext * EPOCH_BLOCKS + 2, 3),
      ],
      poolNames: NAMES,
    })!;
    expect(midRes.columns[1].uncollected_since).toEqual({ 'Pool C': 981_089 });
  });
});

/** The loader's checks (parseTemplateGroups on the home page branch: web/lib/templateGroups.ts), restated. */
function checkShape(raw: Record<string, unknown>) {
  const isStr = (v: unknown) => typeof v === 'string';
  const isCount = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const strs = (v: unknown) => v === undefined || (Array.isArray(v) && v.every(isStr));
  const pairs = (v: unknown) => v === undefined || (Array.isArray(v) && v.every(x => Array.isArray(x) && x.length === 2 && isStr(x[0]) && isCount(x[1])));
  const group = (g: Record<string, unknown>) => {
    expect(['producer', 'miner', 'other']).toContain(g.kind);
    expect(isStr(g.name) && isCount(g.n) && isStr(g.colour)).toBe(true);
    expect(typeof g.hatched).toBe('boolean');
    expect(strs(g.pools) && strs(g.payers) && strs(g.feeds) && pairs(g.creators) && pairs(g.via)).toBe(true);
  };
  for (const key of ['columns', 'pies'] as const) {
    expect(Array.isArray(raw[key])).toBe(true);
    for (const c of raw[key] as Record<string, unknown>[]) {
      expect(isStr(c.label) && isCount(c.tot)).toBe(true);
      if (key === 'columns') expect(isStr(c.title)).toBe(true);
      expect(Array.isArray(c.groups)).toBe(true);
      (c.groups as Record<string, unknown>[]).forEach(group);
    }
  }
  for (const l of raw.legend as Record<string, unknown>[]) expect(isStr(l.name) && isStr(l.colour)).toBe(true);
  const labels = (raw.pies as { label: string }[]).map(p => p.label);
  expect(labels).toEqual(['144 blocks', '2,016 blocks', '12,096 blocks', '52,416 blocks', 'All']);
}

describe('feedProviders (Forks: template providers per episode)', () => {
  // providers: A = feed-a + feed-b, B = feed-c; feed-d alternates payers: its node paying pool 9 has the most sets and
  // is on B; feed-s has too few sets to link (unknown); feed-z isn't in the epoch at all (unknown)
  const nodes = [node('feed-a', 1, 50), node('feed-b', 2, 45), node('feed-c', 3, 40), node('feed-d', 1, 6), node('feed-d', 9, 30),
    node('feed-s', 4, 4)];
  const pairs = [pair(['feed-a', 1], ['feed-b', 2], 45), pair(['feed-c', 3], ['feed-d', 9], 30), pair(['feed-a', 1], ['feed-d', 1], 6)];
  const g = groupEpoch(nodes, pairs);

  it('groups the feeds by provider, largest first, then in the feeds\' order; counts the providers', () => {
    expect(feedProviders(['feed-c', 'feed-a', 'feed-b'], g)).toEqual({ providers: 2, provider_groups: [['feed-a', 'feed-b'], ['feed-c']] });
    expect(feedProviders(['feed-c', 'feed-a'], g)).toEqual({ providers: 2, provider_groups: [['feed-c'], ['feed-a']] });
    expect(feedProviders(['feed-a', 'feed-a'], g)).toEqual({ providers: 1, provider_groups: [['feed-a']] });
  });

  it('takes a feed\'s provider from its node with the most sets', () => {
    expect(feedProviders(['feed-d', 'feed-c'], g)).toEqual({ providers: 1, provider_groups: [['feed-d', 'feed-c']] });
  });

  it('leaves a feed below the set minimum, or not in the epoch, unknown (in no group, not a provider)', () => {
    expect(feedProviders(['feed-a', 'feed-s', 'feed-z'], g)).toEqual({ providers: 1, provider_groups: [['feed-a']] });
    expect(feedProviders(['feed-s', 'feed-z'], g)).toEqual({ providers: 0, provider_groups: [] });
  });

  it('is null without the epoch\'s groups (never another epoch\'s)', () => {
    expect(feedProviders(['feed-a'], undefined)).toEqual({ providers: null, provider_groups: [] });
    const by = groupEpochs([node('feed-a', 1, 10, 10, 3)], [], [{ epoch: 3, heights: 10 }, { epoch: 4, heights: 0 }]);
    expect([...by.keys()]).toEqual([3]);
    expect(feedProviders(['feed-a'], by.get(4))).toEqual({ providers: null, provider_groups: [] });
    expect(feedProviders(['feed-a'], by.get(3))).toEqual({ providers: 1, provider_groups: [['feed-a']] });
  });

  it('groups each epoch with its own rows', () => {
    const by = groupEpochs(
      [node('feed-a', 1, 10, 10, 0), node('feed-b', 2, 10, 10, 0), node('feed-a', 1, 10, 10, 1), node('feed-b', 2, 10, 10, 1)],
      [pair(['feed-a', 1], ['feed-b', 2], 10, 0), pair(['feed-a', 1], ['feed-b', 2], 2, 1)],
      [{ epoch: 0, heights: 2016 }, { epoch: 1, heights: 2016 }]);
    expect(feedProviders(['feed-a', 'feed-b'], by.get(0)).providers).toBe(1);
    expect(feedProviders(['feed-a', 'feed-b'], by.get(1)).providers).toBe(2);
  });
});

describe('blockProviders (one rule with the "All" pie)', () => {
  it('places every block into the exact group counts of the "All" pie', () => {
    const blocks = [
      blk(h0 - 1, 1),                      // before first counted epoch: unplaced
      blk(h0 + 1, 1), blk(h0 + 2, 2), blk(h0 + 3, 3), blk(h0 + 4, 9), blk(h0 + 5, null),
      blk(h0 + 6, 1, 'MinerX'),            // miner-built
      blk(h1 + 1, 1), blk(h1 + 2, 2),
    ];
    const inp = inputs(blocks);
    const derived = deriveTemplateProviders(inp)!;
    const bp = blockProviders(inp)!;
    expect(bp.keyOf.has(h0 - 1)).toBe(false);
    const counts = new Map<string, number>();
    for (const k of bp.keyOf.values()) {
      const name = bp.groups.get(k)!.name;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const allPie = derived.pies.find(p => p.label === 'All')!;
    expect(Object.fromEntries(counts)).toEqual(Object.fromEntries(allPie.groups.map(g => [g.name, g.n])));
  });

  it('credits exact-match blocks and several-providers blocks identically to the "All" pie', () => {
    const nodes = [
      node('FrontA', 1, 900, 900, E0),
      node('OwnA', 1, 700, 700, E0),
      node('OwnC', 3, 500, 500, E0),
    ];
    const blocks = [
      blk(h0 + 1, 1),    // matched OwnA
      blk(h0 + 2, 1),    // unmatched -> falls back to FrontA
      blk(h0 + 3, 9),    // matched FrontA + OwnC -> SEVERAL_PROVIDERS
      blk(h0 + 4, null), // unidentified matched OwnC -> Pool C
    ];
    const blockMatches = new Map([
      [h0 + 1, [nodeKey('OwnA', 1)]],
      [h0 + 3, [nodeKey('FrontA', 1), nodeKey('OwnC', 3)]],
      [h0 + 4, [nodeKey('OwnC', 3)]],
    ]);
    const inp: ProviderInputs = { counted: [{ epoch: E0, heights: 2016 }], nodes, pairs: [], blocks, poolNames: NAMES, blockMatches };
    const derived = deriveTemplateProviders(inp)!;
    const bp = blockProviders(inp)!;
    const counts = new Map<string, number>();
    for (const k of bp.keyOf.values()) {
      const name = bp.groups.get(k)!.name;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const allPie = derived.pies.find(p => p.label === 'All')!;
    expect(Object.fromEntries(counts)).toEqual(Object.fromEntries(allPie.groups.map(g => [g.name, g.n])));
    expect(bp.groups.get(bp.keyOf.get(h0 + 3)!)?.name).toBe(SEVERAL_PROVIDERS);
    expect(bp.groups.get(bp.keyOf.get(h0 + 4)!)?.name).toBe('Pool C');
  });

  it('returns null when nothing is counted', () => {
    expect(blockProviders({ ...inputs([]), counted: [] })).toBeNull();
  });
});
