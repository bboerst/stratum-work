/**
 * The height digest's numbers (lib/heightDigest.ts buildDigest) on synthetic templates: what is counted per feed, which
 * feeds received identical sets, the baseline over the heights before, what is and is not called a departure, and the
 * exclusion rule. The templates are counted as getTemplateCounts counts them (heightDigestSynthetic.ts; the statement
 * itself is checked against the same counting in pgHeightDigest.test.ts).
 */
import { describe, expect, it } from 'vitest';
import {
  buildDigest, countsByHeight, stat, MIN_BASE, PAIR_GONE_USUAL_SHARE, USUAL_SHARE,
  type Departure, type HeightDigest,
} from '../heightDigest';
import {
  FEEDS, H, INTERVAL_MS, NOW, T0, baselineBlockSet, blockRow, countTemplates, digestOf, hashOf, ordinaryHeight, plan,
  scenario, seenAt, type SyntheticTemplate,
} from './heightDigestSynthetic';

const kinds = (d: HeightDigest) => d.departures.map(x => x.kind).sort();
const of = <K extends Departure['kind']>(d: HeightDigest, kind: K) => d.departures.filter((x): x is Extract<Departure, { kind: K }> => x.kind === kind);
describe('stat', () => {
  it('gives the median, the range and how many', () => {
    expect(stat([])).toBeNull();
    expect(stat([3, 1, 2])).toEqual({ median: 2, min: 1, max: 3, n: 3 });
    expect(stat([4, 1, 2, 3])).toEqual({ median: 2.5, min: 1, max: 4, n: 4 });
  });
});

describe('what is counted at a height', () => {
  const parent = hashOf(H - 1), staleParent = hashOf(H - 1, 'e');
  const t0 = seenAt(H - 1);
  const t = (feed: string, conn: number, ms: number, set: string, o: Partial<SyntheticTemplate> = {}): SyntheticTemplate =>
    ({ height: H, feed, conn, at: t0 + ms, parent, set, ntime: 1000, ...o });
  const templates: SyntheticTemplate[] = [
    { height: H - 1, feed: 'Alpha', conn: 1, at: t0 - 1000, parent: hashOf(H - 2), set: 'old' },   // Alpha was there the height before
    t('Alpha', 2, 500, ''),                               // an empty template, on connection b only
    t('Alpha', 1, 1000, 's1'), t('Alpha', 2, 1040, 's1'), // one template on both connections: counted once
    t('Alpha', 1, 31_000, 's1', { ntime: 1030 }),         // the same set sent again: a second template
    t('Beta', 1, 800, 's1'), t('Beta', 1, 20_000, 's2'),  // Beta's first template has transactions
    t('Beta', 1, 25_000, 's3', { parent: staleParent }),  // and one of its templates builds on a stale block
    t('Gamma', 1, 900, ''), t('Gamma', 1, 4000, ''),      // Gamma never sends a transaction set
  ];
  const final = new Map([[H - 1, true], [H, true]]);
  const d = buildDigest({
    height: H, tip: H, now: NOW, counts: countsByHeight(countTemplates(templates, new Map([[H - 1, 'other'], [H, 'other']])), H - 21, H, final, NOW),
    blocks: [blockRow(H - 1, t0), blockRow(H, T0)], stale: [{ height: H - 1, hash: staleParent, pool: 'Pool Two' }],
    match: null, forks: null, drop: new Set(),
  });
  const feed = (name: string) => d.feeds.find(f => f.feed === name)!;

  it('counts exact copies on a feed\'s connections once, sets without the empty templates', () => {
    expect(feed('Alpha')).toMatchObject({ connections: 2, templates: 3, sets: 1, empty_templates: 1, parents: 1 });
    expect(feed('Beta')).toMatchObject({ connections: 1, templates: 3, sets: 3, empty_templates: 0, parents: 2 });
    expect(feed('Gamma')).toMatchObject({ templates: 2, sets: 0, empty_templates: 2 });
  });

  it('measures the empty start from the feed\'s first template to its first with transactions', () => {
    expect(feed('Alpha').empty_ms).toBe(500);
    expect(feed('Beta').empty_ms).toBe(0);            // its first template had transactions
    expect(feed('Gamma').empty_ms).toBeNull();        // it never sent any
  });

  it('times first templates from the earliest reliable feed, and marks a feed without a template at the height before', () => {
    expect(feed('Alpha')).toMatchObject({ reliable: true, first_ms: 0 });
    expect(feed('Beta')).toMatchObject({ reliable: false, first_ms: 300 });
    expect(d.feeds.map(f => f.feed)).toEqual(['Alpha', 'Beta', 'Gamma']);
  });

  it('gives rates over the time between the two blocks', () => {
    expect(d.duration_ms).toBe(INTERVAL_MS);
    expect(feed('Beta')).toMatchObject({ templates_per_min: 0.3, sets_per_min: 0.3 });
  });

  it('lists the parents by kind, naming the feeds only off the active chain\'s block', () => {
    expect(d.parents).toEqual([
      { hash: parent, kind: 'active', pool: null, feeds: 3, templates: 7, names: [] },
      { hash: staleParent, kind: 'stale', pool: 'Pool Two', feeds: 1, templates: 1, names: ['Beta'] },
    ]);
    expect(of(d, 'fork')).toEqual([{ kind: 'fork', parent: staleParent, parent_kind: 'stale', feeds: 1, templates: 1, prev: 0 }]);
  });

  it('counts the identical sets per pair of feeds, over every connection', () => {
    expect(d.pairs).toEqual([{ feeds: ['Alpha', 'Beta'], shared: 1, of: 1, prev: [0, 0] }]);
  });

  it('compares nothing with fewer baseline heights than MIN_BASE', () => {
    expect(d.baseline.heights).toBeLessThan(MIN_BASE);
    expect(kinds(d)).toEqual(['fork']);                // a fork is always listed; nothing else can be called unusual
  });
});

describe('an ordinary height', () => {
  const d = digestOf(scenario());
  const feed = (name: string) => d.feeds.find(f => f.feed === name)!;

  it('has no departure', () => {
    expect(d.departures).toEqual([]);
    expect(d).toMatchObject({ height: H, tip_height: H, generated_at: NOW, state: 'mined', final: false, duration_ms: INTERVAL_MS });
  });

  it('gives each feed its numbers next to its own medians over the 20 heights before', () => {
    expect(feed('Alpha')).toEqual({
      feed: 'Alpha', connections: 2, templates: 21, sets: 20, empty_templates: 1, empty_ms: 2000, first_ms: 0, reliable: true,
      parents: 1, templates_per_min: 2.1, sets_per_min: 2,
      base: { heights: 20, templates_per_min: 2.1, sets_per_min: 2, empty_ms: 2000, first_ms: 0 },
    });
    expect(feed('Beta')).toMatchObject({ empty_ms: 3000, first_ms: 200, base: { heights: 20, empty_ms: 3000, first_ms: 200 } });
    expect(feed('Gamma')).toMatchObject({ sets: 30, empty_templates: 0, empty_ms: 0, first_ms: 700 });
    expect(d.absent_feeds).toEqual([]);
  });

  it('gives the baseline of the blocks and the heights', () => {
    expect(d.baseline).toMatchObject({
      from_height: H - 20, to_height: H - 1, heights: 20, blocks: 20, findings: 0, forks: 0,
      feeds: { median: 9, min: 9, max: 9, n: 20 }, empty_start_feeds: { median: 8, min: 8, max: 8, n: 20 },
      interval_s: { median: 600, min: 600, max: 600, n: 20 },
      match: { verified: 10, no_match: 10, empty_block: 0, unknown: 0 },
    });
    // the set x:<h>:5 first reached us 152.2 s after the block before: 447.8 s before its own block
    expect(d.baseline.match_lead_s).toEqual({ median: 447.8, min: 447.8, max: 447.8, n: 10 });
  });

  it('says which feeds received identical sets, and that they did before', () => {
    expect(d.pairs).toEqual([
      { feeds: ['Alpha', 'Beta'], shared: 20, of: 20, prev: [20, 20] },
      { feeds: ['Eta', 'Theta'], shared: 20, of: 20, prev: [20, 20] },
    ]);
    expect(d.pairs_omitted).toBe(0);
  });

  it('states the block and the feeds whose templates carried its transaction set', () => {
    expect(d.block).toMatchObject({
      hash: hashOf(H), pool: 'Pool One', identified_by: 'address', seen_ms: T0, seen_via: 'zmq', findings: [],
      match: { state: 'verified', closest: null },
    });
    expect(d.block!.match.feeds).toEqual([
      { feed: 'Alpha', connections: ['a', 'b'], lead_ms: 447_800, templates: 2, coinbase: 'coinbase' },
      { feed: 'Beta', connections: ['a'], lead_ms: 446_600, templates: 1, coinbase: 'layout' },
    ]);
  });

  it('is a few KB of JSON', () => {
    expect(JSON.stringify(d).length).toBeLessThan(6000);
  });
});

describe('a height that departs from the heights before', () => {
  const s = scenario(plan({
    Alpha: { emptyMs: 40_000 },            // only empty templates for 40 s (2 s before)
    Beta: { lagMs: 30_400 },               // its first template 30 s after the others
    Gamma: null,                           // nothing from it
    Theta: { sets: 'own' },                // no longer the sets Eta receives
    Iota: { periodMs: INTERVAL_MS },       // one transaction set for the whole height
    Kappa: { emptyMs: 2 * INTERVAL_MS },   // never a transaction set
    Lambda: { parent: hashOf(H - 1, 'e') },   // on a stale block
    Zeta: { sets: 'x' },                   // now the sets Alpha and Beta receive
  }, [{ feed: 'Delta', lagMs: 300 }]), {
    tx_count: 150, has_findings: true,
    flags: [{ key: 'invalid_coinbase_no_merkle', icon: 'error', details: { offenders: [
      { pool_name: 'Kappa', total_sats: 330_000_000, subsidy_sats: 312_500_000, sample_job_id: 'JOBSENTINEL' },
      { pool_name: 'Kappa', total_sats: 330_000_000, subsidy_sats: 312_500_000 }, { pool_name: 'Iota', total_sats: 1, subsidy_sats: 0 }] } }],
  });
  const d = digestOf(s, { stale: [{ height: H - 1, hash: hashOf(H - 1, 'e'), pool: 'Pool Two' }] });

  it('lists each, with the numbers it rests on', () => {
    expect(of(d, 'finding')).toEqual([{ kind: 'finding', key: 'invalid_coinbase_no_merkle', prev: 0 }]);
    expect(d.block!.findings).toEqual([{ key: 'invalid_coinbase_no_merkle', pools: [{ pool: 'Kappa', templates: 2 }, { pool: 'Iota', templates: 1 }] }]);
    expect(of(d, 'block_size')).toEqual([{ kind: 'block_size', what: 'transactions', value: 150, median: 3300, min: 3000, max: 3600 }]);
    expect(of(d, 'fork')).toEqual([{ kind: 'fork', parent: hashOf(H - 1, 'e'), parent_kind: 'stale', feeds: 1, templates: 21, prev: 0 }]);
    expect(of(d, 'feed_absent')).toEqual([{ kind: 'feed_absent', feed: 'Gamma', prev: 20 }]);
    expect(of(d, 'feed_new')).toEqual([{ kind: 'feed_new', feed: 'Delta' }]);
    expect(of(d, 'first_template_late')).toEqual([{ kind: 'first_template_late', feed: 'Beta', value_ms: 30_200, median_ms: 200, max_ms: 200 }]);
    expect(of(d, 'empty_long')).toEqual([{ kind: 'empty_long', feed: 'Alpha', value_ms: 40_000, median_ms: 2000, max_ms: 2000 }]);
    expect(of(d, 'only_empty')).toEqual([{ kind: 'only_empty', feed: 'Kappa', templates: 1 }]);
    expect(of(d, 'rate')).toEqual([
      { kind: 'rate', feed: 'Iota', what: 'templates', value: 0.2, median: 2.1, min: 2.1, max: 2.1 },
      { kind: 'rate', feed: 'Iota', what: 'sets', value: 0.1, median: 2, min: 2, max: 2 },
      { kind: 'rate', feed: 'Kappa', what: 'templates', value: 0.1, median: 2.1, min: 2.1, max: 2.1 },
    ]);
    expect(of(d, 'pair_new').map(p => p.feeds)).toEqual([['Alpha', 'Zeta'], ['Beta', 'Zeta']]);
    expect(of(d, 'pair_new')[0]).toEqual({ kind: 'pair_new', feeds: ['Alpha', 'Zeta'], shared: 19, of: 19, both: 20 });
    expect(of(d, 'pair_gone')).toEqual([{ kind: 'pair_gone', feeds: ['Eta', 'Theta'], prev: [20, 20] }]);
    expect(new Set(kinds(d))).toEqual(new Set(['finding', 'block_size', 'fork', 'feed_absent', 'feed_new', 'first_template_late',
      'empty_long', 'only_empty', 'rate', 'pair_new', 'pair_gone']));
  });

  it('carries no job id from a stored finding', () => {
    expect(JSON.stringify(d)).not.toContain('JOBSENTINEL');
  });
});

describe('a height without a block yet', () => {
  it('counts so far, and does not call a feed absent in the first minute', () => {
    const early = digestOf(scenario(plan({ Gamma: null }), null, 30_000), { now: seenAt(H - 1) + 30_000 });
    expect(early).toMatchObject({ state: 'being_mined', block: null, duration_ms: 30_000, tip_height: H - 1 });
    expect(early.absent_feeds).toEqual([{ feed: 'Gamma', prev: 20 }]);
    expect(early.departures).toEqual([]);
    const later = digestOf(scenario(plan({ Gamma: null }), null, 300_000), { now: seenAt(H - 1) + 300_000 });
    expect(later.departures).toEqual([{ kind: 'feed_absent', feed: 'Gamma', prev: 20 }]);
  });
});

describe('a pool excluded from the live site', () => {
  it('is left out of everything, the baseline included, when its feed is dropped', () => {
    const s = scenario(plan({ Lambda: { parent: hashOf(H - 1, 'e') } }), null, 300_000);
    const open = digestOf(s, { now: seenAt(H - 1) + 300_000 });
    expect(JSON.stringify(open)).toContain('Beta');
    const shut = digestOf(s, { now: seenAt(H - 1) + 300_000, drop: new Set(['Beta', 'Lambda']) });
    expect(JSON.stringify(shut)).not.toMatch(/Beta|Lambda/);
    expect(shut.feeds).toHaveLength(7);
    expect(shut.baseline.feeds).toMatchObject({ median: 7 });   // like for like: not "two feeds fewer than usual"
    expect(shut.pairs.map(p => p.feeds)).toEqual([['Eta', 'Theta']]);
    expect(shut.departures).toEqual([]);                        // Lambda's fork and the missing feeds are not reported
    // a block's match is a fact about the block: the baseline's blocks keep theirs
    expect(shut.baseline.match).toEqual(open.baseline.match);
  });

  it('includes rare mid-height changes in departures, leaves out excluded feeds, and scrubs excluded names from tag values above the tip', () => {
    const midHeightChanges = [
      { feed: 'Alpha', what: 'version' as const, values: ['0x20000000', '0x20000010'], distinct: 2, connections: 1 },
      { feed: 'Alpha', what: 'tag' as const, values: ['', '/Beta/'], distinct: 2, connections: 1 },
      { feed: 'Beta', what: 'tag' as const, values: ['/PoolA/', '/PoolB/'], distinct: 2, connections: 2 },
    ];
    const open = digestOf(scenario(), { midHeightChanges });
    expect(of(open, 'mid_height_change')).toEqual([
      { kind: 'mid_height_change', feed: 'Alpha', what: 'version', values: ['0x20000000', '0x20000010'], distinct: 2, connections: 1 },
      { kind: 'mid_height_change', feed: 'Alpha', what: 'tag', values: ['', '/Beta/'], distinct: 2, connections: 1 },
      { kind: 'mid_height_change', feed: 'Beta', what: 'tag', values: ['/PoolA/', '/PoolB/'], distinct: 2, connections: 2 },
    ]);
    const shut = digestOf(scenario(), { midHeightChanges, drop: new Set(['Beta']) });
    expect(of(shut, 'mid_height_change')).toEqual([
      { kind: 'mid_height_change', feed: 'Alpha', what: 'version', values: ['0x20000000', '0x20000010'], distinct: 2, connections: 1 },
      { kind: 'mid_height_change', feed: 'Alpha', what: 'tag', values: ['', '/****/'], distinct: 2, connections: 1 },
    ]);
    expect(JSON.stringify(shut)).not.toMatch(/beta/i);
  });
});

describe('pair_gone usual-sharing threshold (PAIR_GONE_USUAL_SHARE = 0.95)', () => {
  function pairScenario(sharedHeights: number, bothHeights = 20) {
    const templates: SyntheticTemplate[] = [];
    const blocks = [blockRow(H - 22, seenAt(H - 22))];
    const blockSets = new Map<number, string | null>([[H - 22, baselineBlockSet(H - 22)]]);
    // H - 21 is warmup for reliability only; baseline heights are H - 20 .. H - 1 (20 heights)
    templates.push(...ordinaryHeight(H - 21, seenAt(H - 22), seenAt(H - 21), FEEDS));
    blocks.push(blockRow(H - 21, seenAt(H - 21)));
    blockSets.set(H - 21, baselineBlockSet(H - 21));
    for (let idx = 0; idx < 20; idx++) {
      const h = H - 20 + idx;
      const feeds = idx < sharedHeights
        ? FEEDS                                        // Eta and Theta share 'y'
        : idx < bothHeights
          ? plan({ Theta: { sets: 'own' } })           // both send sets, no shared sets
          : plan({ Theta: null });                     // Theta absent: excluded from `both`
      templates.push(...ordinaryHeight(h, seenAt(h - 1), seenAt(h), feeds));
      blocks.push(blockRow(h, seenAt(h)));
      blockSets.set(h, baselineBlockSet(h));
    }
    // At H, Eta and Theta both send 20 sets (>= 5) but share none
    templates.push(...ordinaryHeight(H, seenAt(H - 1), seenAt(H), plan({ Theta: { sets: 'own' } })));
    blocks.push(blockRow(H, seenAt(H)));
    blockSets.set(H, `x:${H}:5`);
    return { templates, rows: countTemplates(templates, blockSets), blocks, blockSets };
  }

  it('keeps USUAL_SHARE at 0.80 for feeds and sets PAIR_GONE_USUAL_SHARE to 0.95', () => {
    expect(USUAL_SHARE).toBe(0.8);
    expect(PAIR_GONE_USUAL_SHARE).toBe(0.95);
  });

  it('does not fire pair_gone when baseline sharing is between 0.80 and 0.94', () => {
    for (const [shared, both] of [[16, 20], [17, 20], [18, 20], [17, 18]] as const) {
      const d = digestOf(pairScenario(shared, both));
      expect(of(d, 'pair_gone'), `${shared}/${both}`).toEqual([]);
    }
  });

  it('fires pair_gone at or above 0.95 baseline sharing', () => {
    for (const [shared, both] of [[19, 20], [20, 20], [18, 18]] as const) {
      const d = digestOf(pairScenario(shared, both));
      expect(of(d, 'pair_gone'), `${shared}/${both}`).toEqual([{ kind: 'pair_gone', feeds: ['Eta', 'Theta'], prev: [shared, both] }]);
    }
  });

  it('keeps feed_absent at USUAL_SHARE (0.80)', () => {
    function absentScenario(presentHeights: number) {
      const templates: SyntheticTemplate[] = [];
      const blocks = [blockRow(H - 22, seenAt(H - 22))];
      const blockSets = new Map<number, string | null>([[H - 22, baselineBlockSet(H - 22)]]);
      templates.push(...ordinaryHeight(H - 21, seenAt(H - 22), seenAt(H - 21), FEEDS));
      blocks.push(blockRow(H - 21, seenAt(H - 21)));
      blockSets.set(H - 21, baselineBlockSet(H - 21));
      for (let idx = 0; idx < 20; idx++) {
        const h = H - 20 + idx;
        templates.push(...ordinaryHeight(h, seenAt(h - 1), seenAt(h), idx < presentHeights ? FEEDS : plan({ Gamma: null })));
        blocks.push(blockRow(h, seenAt(h)));
        blockSets.set(h, baselineBlockSet(h));
      }
      templates.push(...ordinaryHeight(H, seenAt(H - 1), seenAt(H), plan({ Gamma: null })));
      blocks.push(blockRow(H, seenAt(H)));
      blockSets.set(H, `x:${H}:5`);
      return { templates, rows: countTemplates(templates, blockSets), blocks, blockSets };
    }
    expect(of(digestOf(absentScenario(15)), 'feed_absent')).toEqual([]);
    expect(of(digestOf(absentScenario(16)), 'feed_absent')).toEqual([{ kind: 'feed_absent', feed: 'Gamma', prev: 16 }]);
  });
});
