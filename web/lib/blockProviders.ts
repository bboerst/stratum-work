/**
 * Which template provider built each block, from the block's own transaction set (#441, #319, #524;
 * docs/methodology.md, "Template providers", "A block's template provider"). Pure, unit-tested in
 * lib/__tests__/blockProviders.test.ts; the reads are lib/db/block-providers.ts, the route app/api/block-providers.
 *
 * A block's matched templates are those stored templates carrying exactly its transaction set (the same merkle
 * branches: a full match, as in /api/block-template-matches). Each matched template belongs to a (feed, pool paid)
 * node — the exact node key lib/templateProviders.ts:groupEpoch groups in the block's difficulty epoch — and credits
 * that node's provider group when the node has at least SETS_MIN sets in the epoch. Mapping through the matching
 * template's own node rather than the feed's epoch-largest node prevents multi-node feeds and mid-epoch provider
 * switches from pulling in another provider or mis-crediting blocks. The pool the block pays is never used to pick a
 * provider: a pool's blocks are often built by another provider than the one its own feed is grouped with. Per block,
 * one state:
 *   provider       the matched nodes belong to one provider group
 *   several        they belong to more than one: no rule picks between them, so every one is listed
 *   matched        matched, but no matched node has a provider in that epoch (too few sets, or the epoch isn't counted)
 *   not_matched    no stored template carried the set, and some feed's templates pay the block's pool
 *   not_collected  no stored template carried the set, and no feed's templates pay the block's pool (or it's unidentified)
 *   empty          the block has no transactions besides its coinbase: every empty template "matches", proving nothing
 *   pending        the block's merkle path isn't stored yet (the backend fills it while the node has the block)
 */
import { SETS_MIN } from './templateProviders';

export type CreditState = 'provider' | 'several' | 'matched' | 'not_matched' | 'not_collected' | 'empty' | 'pending';

/** Like CreditState, with 'header_only' for a stale block whose full block data is unavailable (#463). */
export type BlockBuilderState = CreditState | 'header_only';

/** One provider group, as the strip shows it: its name (as on Template providers) and the feeds it serves in the epoch. */
export interface CreditProvider { name: string; feeds: string[] }

/** Compact template-provider credit for a single block (active or stale), for Forks and Block pages (#463). */
export interface BlockBuilderCredit {
  state: BlockBuilderState;
  feeds: string[];
  providers: CreditProvider[];
  epoch: number | null;
}

/** Narrow a BlockCredit to BlockBuilderCredit, marking header-only stale blocks explicitly instead of 'pending'. */
export function blockBuilderCredit(
  credit: Pick<BlockCredit, 'state' | 'feeds' | 'providers' | 'epoch'>,
  opts?: { fullBlock?: boolean },
): BlockBuilderCredit {
  const state: BlockBuilderState = credit.state === 'pending' && opts?.fullBlock === false ? 'header_only' : credit.state;
  return { state, feeds: credit.feeds, providers: credit.providers, epoch: credit.epoch };
}

export interface BlockCredit {
  height: number;
  hash: string;
  pool: string | null;             // the block's own identification (what its coinbase pays or names)
  state: CreditState;
  feeds: string[];                 // feeds whose templates carried exactly the block's transaction set, by name
  providers: CreditProvider[];     // those nodes' provider groups (provider: one; several: each)
  epoch: number | null;            // the epoch whose groups were used (the block's own, else the last counted one)
}

/** One matched template's (feed, pool paid) node: pool is the pool's current name (pools.name), or null when unidentified. */
export interface MatchedNode {
  feed: string;
  pool: string | null;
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
  /** Matched templates' (feed, pool paid) nodes; when present alongside epoch `nodes`, maps each match via its own node. */
  matches?: readonly MatchedNode[];
}

/** One (feed, pool paid) node in an epoch's provider evidence (lib/providersEvidence.ts). */
export interface EpochNode {
  feed: string;
  pool: string | null;
  sets: number;
  provider: number;
}

/** What the credit needs from one epoch's provider evidence (lib/providersEvidence.ts). */
export interface EpochProviders {
  epoch: number;
  providers: { feeds: string[]; payers: string[]; block_pools: { pool: string; blocks: number }[] }[];
  /** Every pool some feed's templates pay or name in the epoch: such a pool's blocks are "collected". */
  paid: ReadonlySet<string>;
  /** The epoch's (feed, pool paid) nodes, each pointing to its provider index in `providers`. */
  nodes?: readonly EpochNode[];
  /** Minimum distinct sets a node needs in the epoch to credit a provider (defaults to templateProviders.ts SETS_MIN). */
  sets_min?: number;
}

export const EPOCH_BLOCKS = 2016;
const UNKNOWN_POOL = 'unknown';

/** Node key over (feed, pool name | null), mirroring templateProviders.ts:nodeKey. */
export const creditNodeKey = (feed: string, pool: string | null): string => `${feed}\u0000${pool ?? ''}`;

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
): BlockCredit[] {
  const groupsFor = (height: number): EpochProviders | null => {
    const own = Math.floor(height / EPOCH_BLOCKS);
    for (let e = own; e >= own - 1; e--) {
      const g = epochs.get(e);
      if (g) return g;
    }
    return null;
  };
  // Index each epoch's nodes once per creditBlocks call: (feed, pool) -> EpochNode, and provider -> node feeds fallback.
  const indexCache = new Map<EpochProviders, { byNode: Map<string, EpochNode>; nodeFeeds: Map<number, string[]> }>();
  const indexFor = (g: EpochProviders) => {
    let idx = indexCache.get(g);
    if (idx) return idx;
    const byNode = new Map<string, EpochNode>();
    const feedsByProv = new Map<number, Set<string>>();
    for (const n of g.nodes ?? []) {
      byNode.set(creditNodeKey(n.feed, n.pool), n);
      let fs = feedsByProv.get(n.provider);
      if (!fs) { fs = new Set(); feedsByProv.set(n.provider, fs); }
      fs.add(n.feed);
    }
    const nodeFeeds = new Map<number, string[]>();
    for (const [pi, fs] of feedsByProv) nodeFeeds.set(pi, [...fs].sort());
    idx = { byNode, nodeFeeds };
    indexCache.set(g, idx);
    return idx;
  };

  return rows.map(r => {
    const base = { height: r.height, hash: r.hash, pool: r.pool };
    const feeds = [...new Set([...r.feeds, ...(r.matches?.map(m => m.feed) ?? [])])].sort();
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
    let nodeFeeds: Map<number, string[]> | undefined;
    if (r.matches && r.matches.length > 0 && g.nodes) {
      const idx = indexFor(g);
      nodeFeeds = idx.nodeFeeds;
      const minSets = g.sets_min ?? SETS_MIN;
      for (const m of r.matches) {
        const node = idx.byNode.get(creditNodeKey(m.feed, m.pool));
        if (node && node.sets >= minSets && node.provider >= 0 && node.provider < g.providers.length) {
          hit.add(node.provider);
        }
      }
    } else {
      g.providers.forEach((p, i) => { if (p.feeds.some(f => feeds.includes(f))) hit.add(i); });
    }
    const providers = [...hit].sort((a, b) => a - b).map(i => {
      const p = g.providers[i];
      // A provider formed solely by a feed's secondary node has p.feeds === []: fall back to its nodes' feeds.
      const pFeeds = p.feeds.length > 0 ? [...p.feeds] : [...(nodeFeeds?.get(i) ?? [])];
      return { name: providerName({ ...p, feeds: pFeeds }), feeds: pFeeds };
    });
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
