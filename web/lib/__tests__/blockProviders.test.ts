import { describe, expect, it } from 'vitest';
import { bucketOf, creditBlocks, creditCoverage, providerColour, providerName, type CreditBlockRow, type EpochProviders } from '../blockProviders';

// Synthetic feeds and pools only (public repository).
const E = 500;                       // the epoch of the heights below
const H = E * 2016 + 100;
const GREY = '#555';
const leads = new Map([['Pool A', '#a00'], ['Pool B', '#0b0']]);

const groups: EpochProviders = {
  epoch: E,
  providers: [
    { feeds: ['FeedA', 'FeedA2'], payers: ['Pool A'], block_pools: [{ pool: 'Pool A', blocks: 10 }] },
    { feeds: ['FeedB'], payers: ['Pool B'], block_pools: [] },
    { feeds: ['FeedC'], payers: ['Pool C'], block_pools: [{ pool: 'Pool C', blocks: 2 }] },
  ],
  paid: new Set(['Pool A', 'Pool B', 'Pool C']),
};
const epochs = new Map<number, EpochProviders | null>([[E, groups]]);
const row = (over: Partial<CreditBlockRow>): CreditBlockRow => ({ height: H, hash: 'aa', pool: 'Pool A', branches: 12, feeds: [], ...over });

describe('creditBlocks', () => {
  it('credits the provider group of the feeds that carried the set', () => {
    const [c] = creditBlocks([row({ feeds: ['FeedA2'] })], epochs, leads, GREY);
    expect(c.state).toBe('provider');
    expect(c.providers).toEqual([{ name: 'Pool A', feeds: ['FeedA', 'FeedA2'], colour: '#a00' }]);
    expect(c.epoch).toBe(E);
  });

  it('never uses the block\'s pool to pick the provider', () => {
    // a Pool A block whose set was only on FeedB: credited to FeedB's provider, not to Pool A's
    const [c] = creditBlocks([row({ pool: 'Pool A', feeds: ['FeedB'] })], epochs, leads, GREY);
    expect(c.state).toBe('provider');
    expect(c.providers[0].feeds).toEqual(['FeedB']);
  });

  it('lists every provider when the set was on several, and picks none', () => {
    const [c] = creditBlocks([row({ feeds: ['FeedC', 'FeedA'] })], epochs, leads, GREY);
    expect(c.state).toBe('several');
    expect(c.providers.map(p => p.feeds[0]).sort()).toEqual(['FeedA', 'FeedC']);
    expect(c.feeds).toEqual(['FeedA', 'FeedC']);
  });

  it('says "matched" when no matched feed has a provider in the epoch', () => {
    expect(creditBlocks([row({ feeds: ['FeedZ'] })], epochs, leads, GREY)[0].state).toBe('matched');
    expect(creditBlocks([row({ feeds: ['FeedA'] })], new Map(), leads, GREY)[0]).toMatchObject({ state: 'matched', epoch: null });
  });

  it('tells "not matched" from "pool not collected" by whether a feed pays the pool', () => {
    expect(creditBlocks([row({ pool: 'Pool B' })], epochs, leads, GREY)[0].state).toBe('not_matched');
    expect(creditBlocks([row({ pool: 'Pool M' })], epochs, leads, GREY)[0].state).toBe('not_collected');
    expect(creditBlocks([row({ pool: 'Unknown' })], epochs, leads, GREY)[0].state).toBe('not_collected');
    expect(creditBlocks([row({ pool: null })], epochs, leads, GREY)[0].state).toBe('not_collected');
    // a renamed pool: the block keeps its old name, the evidence uses the current one
    expect(creditBlocks([row({ pool: 'Old B', pool_now: 'Pool B' })], epochs, leads, GREY)[0]).toMatchObject({ state: 'not_matched', pool: 'Old B' });
  });

  it('keeps empty and not-yet-stored blocks apart from unmatched ones', () => {
    expect(creditBlocks([row({ branches: 0, feeds: ['FeedA'] })], epochs, leads, GREY)[0]).toMatchObject({ state: 'empty', providers: [] });
    expect(creditBlocks([row({ branches: null })], epochs, leads, GREY)[0]).toMatchObject({ state: 'pending', providers: [] });
  });

  it('uses the last counted epoch for a new epoch\'s first blocks', () => {
    const [c] = creditBlocks([row({ height: (E + 1) * 2016 + 3, feeds: ['FeedB'] })], new Map([[E + 1, null], [E, groups]]), leads, GREY);
    expect(c).toMatchObject({ state: 'provider', epoch: E });
  });
});

describe('providerColour', () => {
  it('takes the first of its blocks\' pools with a colour; else grey, also when only its payer has one', () => {
    expect(providerColour(groups.providers[0], leads, GREY)).toBe('#a00');
    expect(providerColour(groups.providers[1], leads, GREY)).toBe(GREY);
    expect(providerColour(groups.providers[2], leads, GREY)).toBe(GREY);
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
    const cs = creditBlocks([row({ feeds: ['FeedA'] }), row({ pool: 'Pool M' }), row({ branches: null })], epochs, leads, GREY);
    expect(creditCoverage(cs)).toMatchObject({ provider: 1, not_collected: 1, pending: 1, total: 3 });
  });
  it('aligns heights to buckets of 16', () => {
    expect(bucketOf(979363)).toBe(979360);
    expect(bucketOf(16)).toBe(16);
    expect(bucketOf(15)).toBe(0);
  });
});
