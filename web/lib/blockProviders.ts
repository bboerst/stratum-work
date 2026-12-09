/**
 * Which template provider built each block, from the block's own transaction set (#441, #319; docs/methodology.md,
 * "Template providers", "A block's template provider"). Pure, unit-tested in lib/__tests__/blockProviders.test.ts; the
 * reads are lib/db/block-providers.ts, the route app/api/block-providers.
 *
 * A block's feeds are those whose stored templates carried exactly its transaction set (the same merkle branches: a
 * full match, as in /api/block-template-matches). Its template provider is the provider group those feeds belong to in
 * the block's difficulty epoch (lib/templateProviders.ts: feeds grouped by the transaction sets they share). The pool
 * the block pays is never used to pick a provider: a pool's blocks are often built by another provider than the one
 * its own feed is grouped with. Per block, one state:
 *   provider       the matched feeds belong to one provider group
 *   several        they belong to more than one: no rule picks between them, so every one is listed
 *   matched        matched, but no matched feed has a provider in that epoch (too few sets, or the epoch isn't counted)
 *   not_matched    no stored template carried the set, and some feed's templates pay the block's pool
 *   not_collected  no stored template carried the set, and no feed's templates pay the block's pool (or it's unidentified)
 *   empty          the block has no transactions besides its coinbase: every empty template "matches", proving nothing
 *   pending        the block's merkle path isn't stored yet (the backend fills it while the node has the block)
 */

export type CreditState = 'provider' | 'several' | 'matched' | 'not_matched' | 'not_collected' | 'empty' | 'pending';

/** One provider group, as the strip shows it: its name, the feeds it serves in the epoch and its colour (as on Template providers). */
export interface CreditProvider { name: string; feeds: string[]; colour: string }

export interface BlockCredit {
  height: number;
  hash: string;
  pool: string | null;             // the block's own identification (what its coinbase pays or names)
  state: CreditState;
  feeds: string[];                 // feeds whose templates carried exactly the block's transaction set, by name
  providers: CreditProvider[];     // those feeds' provider groups (provider: one; several: each)
  epoch: number | null;            // the epoch whose groups were used (the block's own, else the last counted one)
}

/** The block and its full matches, as read (lib/db/block-providers.ts). */
export interface CreditBlockRow {
  height: number;
  hash: string;
  pool: string | null;
  /** The block's pool by its current name (pools.name by id; null: unidentified), as the provider evidence names pools. */
  pool_now?: string | null;
  branches: number | null;         // merkle path length; null: not stored yet
  feeds: string[];                 // feeds with a full match
}

/** What the credit needs from one epoch's provider evidence (lib/providersEvidence.ts). */
export interface EpochProviders {
  epoch: number;
  providers: { feeds: string[]; payers: string[]; block_pools: { pool: string; blocks: number }[] }[];
  /** Every pool some feed's templates pay or name in the epoch: such a pool's blocks are "collected". */
  paid: ReadonlySet<string>;
}

export const EPOCH_BLOCKS = 2016;
const UNKNOWN_POOL = 'unknown';

/**
 * A provider's colour, as its column on the Template providers page draws it: the colour of the first of its blocks'
 * pools (most blocks first) that leads a colour there; otherwise `grey` (a provider with no block that epoch too).
 */
export function providerColour(p: EpochProviders['providers'][number], leads: ReadonlyMap<string, string>, grey: string): string {
  for (const name of p.block_pools.map(b => b.pool)) {
    const c = leads.get(name);
    if (c) return c;
  }
  return grey;
}

/**
 * A provider's name, as the Template providers page names a group: the pool with most of its blocks that epoch, then
 * "+N" for the other pools its templates pay. A provider with no block that epoch is named by the pool its templates
 * pay, else by its first feed.
 */
export function providerName(p: EpochProviders['providers'][number] & { feeds: string[] }): string {
  const first = p.block_pools[0]?.pool ?? p.payers[0] ?? p.feeds[0] ?? 'unnamed';
  const extra = p.payers.length - 1;
  return first + (extra > 0 ? ` +${extra}` : '');
}

/**
 * Credit each block. `epochs` holds the provider groups by epoch; a block whose epoch has none (a new epoch's first
 * blocks, before their heights are counted) uses the last counted epoch before it, as the Template providers page does.
 */
export function creditBlocks(
  rows: readonly CreditBlockRow[], epochs: ReadonlyMap<number, EpochProviders | null>,
  leads: ReadonlyMap<string, string>, grey: string,
): BlockCredit[] {
  const groupsFor = (height: number): EpochProviders | null => {
    const own = Math.floor(height / EPOCH_BLOCKS);
    for (let e = own; e >= own - 1; e--) {
      const g = epochs.get(e);
      if (g) return g;
    }
    return null;
  };
  return rows.map(r => {
    const base = { height: r.height, hash: r.hash, pool: r.pool };
    const feeds = [...new Set(r.feeds)].sort();
    if (r.branches === null) return { ...base, state: 'pending' as const, feeds: [], providers: [], epoch: null };
    if (r.branches === 0) return { ...base, state: 'empty' as const, feeds: [], providers: [], epoch: null };
    const g = groupsFor(r.height);
    if (feeds.length === 0) {
      const name = r.pool_now !== undefined ? r.pool_now : r.pool;
      const collected = name !== null && name.toLowerCase() !== UNKNOWN_POOL && !!g?.paid.has(name);
      return { ...base, state: collected ? 'not_matched' as const : 'not_collected' as const, feeds, providers: [], epoch: g?.epoch ?? null };
    }
    if (!g) return { ...base, state: 'matched' as const, feeds, providers: [], epoch: null };
    const hit = new Set<number>();
    g.providers.forEach((p, i) => { if (p.feeds.some(f => feeds.includes(f))) hit.add(i); });
    const providers = [...hit].map(i => ({ name: providerName(g.providers[i]), feeds: [...g.providers[i].feeds], colour: providerColour(g.providers[i], leads, grey) }));
    const state = providers.length === 0 ? 'matched' as const : providers.length === 1 ? 'provider' as const : 'several' as const;
    return { ...base, state, feeds, providers, epoch: g.epoch };
  });
}

/** Coverage over a set of credited blocks: how many have each state (the strip's hover, checklist item 8). */
export function creditCoverage(credits: readonly BlockCredit[]): Record<CreditState, number> & { total: number } {
  const out = { provider: 0, several: 0, matched: 0, not_matched: 0, not_collected: 0, empty: 0, pending: 0, total: 0 };
  for (const c of credits) { out[c.state]++; out.total++; }
  return out;
}

/** Heights are read in aligned buckets of this many, so a bucket is one cacheable request. */
export const CREDIT_BUCKET = 16;
export const bucketOf = (height: number) => Math.floor(height / CREDIT_BUCKET) * CREDIT_BUCKET;
