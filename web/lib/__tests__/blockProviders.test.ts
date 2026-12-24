import { describe, expect, it } from 'vitest';
import { blockBuilderCredit, bucketOf, creditBlocks, creditCoverage, providerName, type CreditBlockRow, type EpochProviders } from '../blockProviders';
import { creditText } from '../creditWords';
import { deriveEvidence } from '../providersEvidence';

// Synthetic feeds and pools only (public repository).
const E = 500;                       // the epoch of the heights below
const H = E * 2016 + 100;

const groups: EpochProviders = {
  epoch: E,
  providers: [
    { feeds: ['FeedA', 'FeedA2'], payers: ['Pool A'], block_pools: [{ pool: 'Pool A', blocks: 10 }] },
    { feeds: ['FeedB'], payers: ['Pool B'], block_pools: [] },
    { feeds: ['FeedC'], payers: ['Pool C'], block_pools: [{ pool: 'Pool C', blocks: 2 }] },
  ],
  paid: new Set(['Pool A', 'Pool B', 'Pool C']),
  nodes: [
    { feed: 'FeedA', pool: 'Pool A', sets: 500, provider: 0 },
    { feed: 'FeedA2', pool: 'Pool A', sets: 400, provider: 0 },
    { feed: 'FeedB', pool: 'Pool B', sets: 300, provider: 1 },
    { feed: 'FeedC', pool: 'Pool C', sets: 200, provider: 2 },
  ],
  sets_min: 5,
};
const epochs = new Map<number, EpochProviders | null>([[E, groups]]);
const row = (over: Partial<CreditBlockRow>): CreditBlockRow => ({ height: H, hash: 'aa', pool: 'Pool A', branches: 12, feeds: [], ...over });

describe('creditBlocks', () => {
  it('credits the provider group of the feeds that carried the set (single-node feeds agree 100%)', () => {
    const [byFeed] = creditBlocks([row({ feeds: ['FeedA2'] })], epochs);
    const [byNode] = creditBlocks([row({ feeds: ['FeedA2'], matches: [{ feed: 'FeedA2', pool: 'Pool A' }] })], epochs);
    expect(byFeed).toEqual(byNode);
    expect(byNode.state).toBe('provider');
    expect(byNode.providers).toEqual([{ name: 'Pool A', feeds: ['FeedA', 'FeedA2'] }]);
    expect(byNode.epoch).toBe(E);
  });

  it('never uses the block\'s pool to pick the provider', () => {
    // a Pool A block whose set was only on FeedB: credited to FeedB's provider, not to Pool A's
    const [c] = creditBlocks([row({ pool: 'Pool A', feeds: ['FeedB'], matches: [{ feed: 'FeedB', pool: 'Pool B' }] })], epochs);
    expect(c.state).toBe('provider');
    expect(c.providers[0].feeds).toEqual(['FeedB']);
  });

  it('lists every provider when the set was on several, and picks none', () => {
    const [c] = creditBlocks([row({
      feeds: ['FeedC', 'FeedA'],
      matches: [{ feed: 'FeedC', pool: 'Pool C' }, { feed: 'FeedA', pool: 'Pool A' }],
    })], epochs);
    expect(c.state).toBe('several');
    expect(c.providers.map(p => p.feeds[0])).toEqual(['FeedA', 'FeedC']);
    expect(c.feeds).toEqual(['FeedA', 'FeedC']);
  });

  it('maps a multi-node feed through its matching template\'s own (feed, pool paid) node, not its largest node', () => {
    // MultiFeed has two nodes: (MultiFeed, Pool A) with 600 sets in Provider A (so feedOf[MultiFeed] = Provider A),
    // and (MultiFeed, Pool B) with 250 sets in Provider B.
    const multiGroups: EpochProviders = {
      epoch: E,
      providers: [
        { feeds: ['FeedA', 'MultiFeed'], payers: ['Pool A'], block_pools: [{ pool: 'Pool A', blocks: 50 }] },
        { feeds: ['FeedB'], payers: ['Pool B'], block_pools: [{ pool: 'Pool B', blocks: 30 }] },
      ],
      paid: new Set(['Pool A', 'Pool B']),
      nodes: [
        { feed: 'FeedA', pool: 'Pool A', sets: 700, provider: 0 },
        { feed: 'MultiFeed', pool: 'Pool A', sets: 600, provider: 0 },
        { feed: 'FeedB', pool: 'Pool B', sets: 400, provider: 1 },
        { feed: 'MultiFeed', pool: 'Pool B', sets: 250, provider: 1 },
      ],
      sets_min: 5,
    };
    const mEpochs = new Map<number, EpochProviders | null>([[E, multiGroups]]);

    // Block matched ONLY by (MultiFeed, Pool B): must credit ONLY Pool B (not Pool A!)
    const [solo] = creditBlocks([row({
      pool: 'Pool B',
      feeds: ['MultiFeed'],
      matches: [{ feed: 'MultiFeed', pool: 'Pool B' }],
    })], mEpochs);
    expect(solo.state).toBe('provider');
    expect(solo.providers).toEqual([{ name: 'Pool B', feeds: ['FeedB'] }]);

    // Block matched by (FeedB, Pool B) and (MultiFeed, Pool B): must credit ONLY Pool B (not bogus "several"!)
    const [joint] = creditBlocks([row({
      pool: 'Pool B',
      feeds: ['FeedB', 'MultiFeed'],
      matches: [{ feed: 'FeedB', pool: 'Pool B' }, { feed: 'MultiFeed', pool: 'Pool B' }],
    })], mEpochs);
    expect(joint.state).toBe('provider');
    expect(joint.providers).toEqual([{ name: 'Pool B', feeds: ['FeedB'] }]);
    expect(joint.feeds).toEqual(['FeedB', 'MultiFeed']);
  });

  it('handles a mid-epoch provider switch cleanly end-to-end through deriveEvidence', () => {
    // SwitchFeed spent the first half of the epoch paying Pool X (sharing sets with FeedX) and switched mid-epoch
    // to paying Pool Y (sharing sets with FeedY). Its largest node is (SwitchFeed, Pool X), so feedOf[SwitchFeed]
    // points to Provider X, while node (SwitchFeed, Pool Y) sits in Provider Y.
    const poolNames = new Map([[1, 'Pool X'], [2, 'Pool Y']]);
    const ev = deriveEvidence({
      epoch: E,
      heights: 1000,
      nodes: [
        { epoch: E, feed: 'FeedX', pool_id: 1, sets: 1000, templates: 1000 },
        { epoch: E, feed: 'SwitchFeed', pool_id: 1, sets: 550, templates: 550 },
        { epoch: E, feed: 'FeedY', pool_id: 2, sets: 900, templates: 900 },
        { epoch: E, feed: 'SwitchFeed', pool_id: 2, sets: 450, templates: 450 },
      ],
      pairs: [
        { epoch: E, feed_a: 'FeedX', pool_a: 1, feed_b: 'SwitchFeed', pool_b: 1, shared: 520 },
        { epoch: E, feed_a: 'FeedY', pool_a: 2, feed_b: 'SwitchFeed', pool_b: 2, shared: 430 },
      ],
      blocks: [
        { height: E * 2016 + 1, pool_id: 1, pool: 'Pool X', creator: null, time_ms: 1000 },
        { height: E * 2016 + 2, pool_id: 2, pool: 'Pool Y', creator: null, time_ms: 2000 },
      ],
      poolNames,
      tip_height: E * 2016 + 1000,
      generated_at: 3000,
    });
    const ep: EpochProviders = {
      epoch: E,
      providers: ev.providers,
      paid: new Set(ev.nodes.map(n => n.pool).filter((p): p is string => p !== null)),
      nodes: ev.nodes,
      sets_min: ev.sets_min,
    };
    const epMap = new Map<number, EpochProviders | null>([[E, ep]]);

    // Post-switch block carried by FeedY and SwitchFeed (both paying Pool Y): clean single provider Pool Y
    const [afterSwitch] = creditBlocks([row({
      pool: 'Pool Y',
      feeds: ['FeedY', 'SwitchFeed'],
      matches: [{ feed: 'FeedY', pool: 'Pool Y' }, { feed: 'SwitchFeed', pool: 'Pool Y' }],
    })], epMap);
    expect(afterSwitch.state).toBe('provider');
    expect(afterSwitch.providers.map(p => p.name)).toEqual(['Pool Y']);

    // Pre-switch block carried by FeedX and SwitchFeed (both paying Pool X): clean single provider Pool X
    const [beforeSwitch] = creditBlocks([row({
      pool: 'Pool X',
      feeds: ['FeedX', 'SwitchFeed'],
      matches: [{ feed: 'FeedX', pool: 'Pool X' }, { feed: 'SwitchFeed', pool: 'Pool X' }],
    })], epMap);
    expect(beforeSwitch.state).toBe('provider');
    expect(beforeSwitch.providers.map(p => p.name)).toEqual(['Pool X']);
  });

  it('does not fall back to feedOf when a matched (feed, pool) node is absent or below SETS_MIN', () => {
    const sparseGroups: EpochProviders = {
      epoch: E,
      providers: [
        { feeds: ['FeedA'], payers: ['Pool A'], block_pools: [{ pool: 'Pool A', blocks: 10 }] },
        { feeds: ['FeedB'], payers: ['Pool B'], block_pools: [{ pool: 'Pool B', blocks: 10 }] },
        // singleton group created by a < SETS_MIN secondary node
        { feeds: [], payers: ['Pool B'], block_pools: [] },
      ],
      paid: new Set(['Pool A', 'Pool B']),
      nodes: [
        { feed: 'FeedA', pool: 'Pool A', sets: 500, provider: 0 },
        { feed: 'FeedB', pool: 'Pool B', sets: 500, provider: 1 },
        { feed: 'FeedA', pool: 'Pool B', sets: 3, provider: 2 },
      ],
      sets_min: 5,
    };
    const sEpochs = new Map<number, EpochProviders | null>([[E, sparseGroups]]);

    // Node with < SETS_MIN (3 < 5) does not credit singleton group 2 and does not fall back to FeedA's Pool A group
    const [belowMin] = creditBlocks([row({
      pool: 'Pool B',
      feeds: ['FeedA'],
      matches: [{ feed: 'FeedA', pool: 'Pool B' }],
    })], sEpochs);
    expect(belowMin.state).toBe('matched');
    expect(belowMin.providers).toEqual([]);

    // Brand-new node (FeedA, Pool C) not yet in epoch's nodes: does not pull in FeedA's old Pool A group
    const [newNodeWithPeer] = creditBlocks([row({
      pool: 'Pool B',
      feeds: ['FeedA', 'FeedB'],
      matches: [{ feed: 'FeedA', pool: 'Pool C' }, { feed: 'FeedB', pool: 'Pool B' }],
    })], sEpochs);
    expect(newNodeWithPeer.state).toBe('provider');
    expect(newNodeWithPeer.providers.map(p => p.name)).toEqual(['Pool B']);
  });

  it('maps unidentified-payer nodes (pool: null) and secondary-node-only providers without empty feeds', () => {
    const nullNodeGroups: EpochProviders = {
      epoch: E,
      providers: [
        { feeds: ['FeedA'], payers: ['Pool A'], block_pools: [{ pool: 'Pool A', blocks: 10 }] },
        // secondary node (FeedA, null) stands in its own provider with p.feeds === []
        { feeds: [], payers: [], block_pools: [] },
      ],
      paid: new Set(['Pool A']),
      nodes: [
        { feed: 'FeedA', pool: 'Pool A', sets: 500, provider: 0 },
        { feed: 'FeedA', pool: null, sets: 25, provider: 1 },
      ],
      sets_min: 5,
    };
    const [c] = creditBlocks([row({
      pool: null,
      feeds: ['FeedA'],
      matches: [{ feed: 'FeedA', pool: null }],
    })], new Map([[E, nullNodeGroups]]));
    expect(c.state).toBe('provider');
    expect(c.providers).toEqual([{ name: 'FeedA', feeds: ['FeedA'] }]);
  });

  it('says "matched" when no matched feed or node has a provider in the epoch', () => {
    expect(creditBlocks([row({ feeds: ['FeedZ'], matches: [{ feed: 'FeedZ', pool: 'Pool Z' }] })], epochs)[0].state).toBe('matched');
    expect(creditBlocks([row({ feeds: ['FeedZ'] })], epochs)[0].state).toBe('matched');
    expect(creditBlocks([row({ feeds: ['FeedA'], matches: [{ feed: 'FeedA', pool: 'Pool A' }] })], new Map())[0]).toMatchObject({ state: 'matched', epoch: null });
  });

  it('tells "not matched" from "pool not collected" by whether a feed pays the pool', () => {
    expect(creditBlocks([row({ pool: 'Pool B' })], epochs)[0].state).toBe('not_matched');
    expect(creditBlocks([row({ pool: 'Pool M' })], epochs)[0].state).toBe('not_collected');
    expect(creditBlocks([row({ pool: 'Unknown' })], epochs)[0].state).toBe('not_collected');
    expect(creditBlocks([row({ pool: null })], epochs)[0].state).toBe('not_collected');
    // a renamed pool: the block keeps its old name, the evidence uses the current one
    expect(creditBlocks([row({ pool: 'Old B', pool_now: 'Pool B' })], epochs)[0]).toMatchObject({ state: 'not_matched', pool: 'Old B' });
  });

  it('keeps empty and not-yet-stored blocks apart from unmatched ones', () => {
    expect(creditBlocks([row({ branches: 0, feeds: ['FeedA'], matches: [{ feed: 'FeedA', pool: 'Pool A' }] })], epochs)[0]).toMatchObject({ state: 'empty', providers: [], feeds: [] });
    expect(creditBlocks([row({ branches: null })], epochs)[0]).toMatchObject({ state: 'pending', providers: [] });
  });

  it('uses the last counted epoch for a new epoch\'s first blocks', () => {
    const [c] = creditBlocks([row({ height: (E + 1) * 2016 + 3, feeds: ['FeedB'], matches: [{ feed: 'FeedB', pool: 'Pool B' }] })], new Map([[E + 1, null], [E, groups]]));
    expect(c).toMatchObject({ state: 'provider', epoch: E });
  });
});

describe('providerName', () => {
  it('names a provider as Template providers does: its top block pool, +N other pools paid', () => {
    expect(providerName(groups.providers[0])).toBe('Pool A');
    expect(providerName({ feeds: ['F1'], payers: ['Pool A', 'Pool D', 'Pool E'], block_pools: [{ pool: 'Pool D', blocks: 5 }, { pool: 'Pool A', blocks: 1 }] })).toBe('Pool D +2');
    // no block that epoch: the pool it pays, else its feed
    expect(providerName(groups.providers[1])).toBe('Pool B');
    expect(providerName({ feeds: ['F9'], payers: [], block_pools: [] })).toBe('F9');
  });
});

describe('creditCoverage and buckets', () => {
  it('counts each state', () => {
    const cs = creditBlocks([row({ feeds: ['FeedA'], matches: [{ feed: 'FeedA', pool: 'Pool A' }] }), row({ pool: 'Pool M' }), row({ branches: null })], epochs);
    expect(creditCoverage(cs)).toMatchObject({ provider: 1, not_collected: 1, pending: 1, total: 3 });
  });
  it('aligns heights to buckets of 16', () => {
    expect(bucketOf(979363)).toBe(979360);
    expect(bucketOf(16)).toBe(16);
    expect(bucketOf(15)).toBe(0);
  });
});

describe('blockBuilderCredit and creditText (#463)', () => {
  it('marks header-only stale blocks explicitly instead of pending, and never invents a provider', () => {
    const [pending] = creditBlocks([row({ branches: null })], epochs);
    const hdr = blockBuilderCredit(pending, { fullBlock: false });
    expect(hdr).toEqual({ state: 'header_only', feeds: [], providers: [], epoch: null });
    expect(creditText(hdr)).toEqual({
      text: 'header only',
      title: "Full block unavailable (header only): transactions aren't stored, so no template match can be checked.",
    });
    expect(blockBuilderCredit(pending, { fullBlock: true }).state).toBe('pending');
    const [prov] = creditBlocks([row({ feeds: ['FeedA'], matches: [{ feed: 'FeedA', pool: 'Pool A' }] })], epochs);
    expect(blockBuilderCredit(prov, { fullBlock: true })).toEqual({
      state: 'provider', feeds: ['FeedA'], providers: [{ name: 'Pool A', feeds: ['FeedA', 'FeedA2'] }], epoch: E,
    });
  });
});
