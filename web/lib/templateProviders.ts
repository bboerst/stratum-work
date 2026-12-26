/**
 * Template providers ("Who builds the templates" on the home page; docs/methodology.md, "Template providers"),
 * derived at read time from the backend's per-height counts (template_set_feeds, template_set_pairs; read in
 * lib/db/template-providers.ts). Pure functions (ownCreatorPrefixes alone reads the environment), unit-tested in
 * lib/__tests__/templateProviders.test.ts.
 *
 * Per difficulty epoch (2,016 blocks):
 *   node     (feed, pool paid). An unidentified payer (pool null) is a node of its own, named by its feed.
 *   edge     two nodes share a template provider when the transaction sets both received are at least SHARE_MIN (80%)
 *            of the smaller node's sets, both having at least SETS_MIN (5). Sets are counted per height, so the same
 *            set at two heights is two units (the backend's counts add up exactly).
 *   group    the connected components of the edges: one template provider each. A node can't join two separate
 *            providers: at least 80% of its sets on each would need sets both providers received, so they share one.
 *   feed     a feed's provider (Forks: providers per episode) is the group of its node with the most sets, when that
 *            node has at least SETS_MIN; otherwise unknown. A group lists only the feeds it is the provider of.
 * Blocks (our best chain, exact by height):
 *   miner    the coinbase names a DATUM template creator that isn't one of the pool's own (ownCreatorPrefixes), or
 *            carries a DATUM gateway's default tag (creator UNNAMED_CREATOR): a miner-built template, its own kind,
 *            split by creator.
 *   matched  otherwise, where stored templates at the block's height carried exactly the block's non-empty transaction
 *            set (template_set_feeds.matched_block), each matched (feed, pool paid) node with at least SETS_MIN sets
 *            in the epoch names its provider group:
 *            - one provider group: credit that provider (the block's coinbase pool never changes);
 *            - several provider groups: if the block's coinbase pool has a node (>= SETS_MIN sets) in one or more of
 *              those matched groups, credit the matched group whose node paying that pool has the most sets; otherwise
 *              leave the block unplaced as SEVERAL_PROVIDERS (never credit an unmatched provider).
 *   fallback when no stored template matched a provider in the epoch (unmatched, empty block, or not yet backfilled),
 *            the block's pool (blocks.pool_id) falls back to the group of the node paying that pool with the most sets
 *            in the block's epoch (then templates, then node key).
 *   other    "not on our feeds" when no node pays the block's pool (its `via` counts them by pool: the pools whose
 *            templates we didn't collect in that epoch); "unidentified" when the block's pool is; "several providers"
 *            when several providers carried the exact set and none pays the block's pool.
 * Columns are the epochs with counted heights, plus the tip's epoch while its first heights aren't counted yet; pies are
 * the last 144 / 2,016 / 12,096 / 52,416 blocks and all blocks from the first counted epoch, each block counted with
 * its own epoch's groups. A block above the last counted epoch (a new epoch's first blocks, before their windows close)
 * uses the last counted epoch's groups. Share visuals default to the last 2,016 blocks (DEFAULT_PIE_BLOCKS;
 * docs/methodology.md, "Share windows"): the legend is ordered by that pie.
 *
 * Colours: the 8 lead pools with the most blocks over all columns get the palette, in that order; a group's colour is
 * that of the first of its pools (most blocks first) that has one, other groups are grey. In the pies a group is
 * merged across epochs by that identity, so one provider is one slice. Never a payout script or address: nodes are
 * named by feed and pool only.
 */

import { NEVER_FOREIGN_POOLS } from "./foreignCoinbase";

export const EPOCH_BLOCKS = 2016;
export const SHARE_MIN = 0.8;
export const SETS_MIN = 5;
/** Generic feed-loss detection thresholds (docs/methodology.md, "Template providers on Home"). */
export const FEED_LOSS_MIN_EPOCH_BLOCKS = 36;
export const FEED_LOSS_MIN_BLOCKS = 5;
export const FEED_LOSS_MIN_SHARE = 0.1;
export const FEED_LOSS_WIDEN_MIN_SHARE = 0.05;
/** Cross-operator exact mined-block match rule for partial-sharing sensitivity (docs/methodology.md, "Who would have to cooperate"). */
export const PARTIAL_N_MIN = 20;
export const PARTIAL_MATCHES_MIN = 5;
export const PARTIAL_SHARE_MIN = 0.05;
/** One-sided 95% normal quantile (Phi^-1(0.95)) for the Wilson lower bound on cross-operator exact block matches. */
const Z95 = 1.6448536269514722;
export const PIE_RANGES: readonly { blocks: number | null; label: string }[] = [
  { blocks: 144, label: "144 blocks" }, { blocks: 2016, label: "2,016 blocks" }, { blocks: 12096, label: "12,096 blocks" },
  { blocks: 52416, label: "52,416 blocks" }, { blocks: null, label: "All" },
];
/** The default share window: the legend's order, and the pie a page shows first (docs/methodology.md, "Share windows"). */
export const DEFAULT_PIE_BLOCKS = 2016;
export const PALETTE = ["#f59e0b", "#3b82f6", "#8b5cf6", "#ef4444", "#10b981", "#06b6d4", "#f472b6", "#84cc16"];
export const GREY = "#5d5c57";
export const OTHER_COLOUR = "#2a2a28";
export const MINER_COLOUR = "#facc15";
export const CREATORS_MAX = 40;
export const NOT_ON_FEEDS = "not on our feeds";
export const UNIDENTIFIED = "unidentified";
export const SEVERAL_PROVIDERS = "several providers";
/** The creator of a miner-built block whose coinbase carries a DATUM gateway's default tag (no name of its own). */
export const UNNAMED_CREATOR = "unnamed (default tag)";

// --- inputs ---------------------------------------------------------------------------------------------------------
export interface NodeRow {
  epoch: number;
  feed: string;
  pool_id: number | null;
  sets: number;
  templates: number;
  /** Highest counted block height in `epoch` where this node delivered a non-empty template (`template_set_feeds`). */
  last_height?: number;
}
export interface PairRow { epoch: number; feed_a: string; pool_a: number | null; feed_b: string; pool_b: number | null; shared: number }
export interface BlockRow {
  height: number;
  pool_id: number | null;
  pool: string | null;               // the block's pool name (blocks.mining_pool)
  creator: string | null;            // mining_pool.datum_template_creator, or UNNAMED_CREATOR for a gateway default
  time_ms: number;
}
export interface ProviderInputs {
  nodes: NodeRow[];
  pairs: PairRow[];
  counted: { epoch: number; heights: number }[];   // epochs with counted heights
  blocks: BlockRow[];                                // best chain, height ascending
  poolNames: Map<number, string>;                    // pools.id -> name
  ownCreatorPrefixes?: readonly string[];
  /** Per height, the (feed, pool_id) nodes whose templates carried exactly the active chain block's transaction set. */
  blockMatches?: ReadonlyMap<number, readonly NodeKey[]>;
}

// --- output (the home page loader's shape: web/lib/templateGroups.ts on the home page branch) -----------------------
export type GroupKind = "producer" | "miner" | "other";
export interface TemplateGroup {
  name: string; n: number; colour: string; hatched: boolean; pools: string[]; payers: string[]; feeds: string[];
  kind: GroupKind; creators: [string, number][]; via: [string, number][];
  /** A producer group's blocks per pool, in the order of `pools` (the share of blocks of one pool in an epoch, #478). */
  pool_n?: number[];
  /** Column producer groups only: 0-based operator unit index (providers joined when their nodes pay the same identified pool). */
  op?: number;
  /** Column producer groups only: blocks in this group credited by a unique exact transaction-set match (`matched_block`). */
  proven_n?: number;
}
export interface GroupColumn {
  label: string;
  title: string;
  tot: number;
  groups: TemplateGroup[];
  /** Blocks credited to a provider by a unique exact transaction-set match (`matched_block` -> 1 provider group). */
  proven?: number;
  /** Blocks matching several provider groups, credited to one by the matched-payer tiebreak. */
  tiebreak?: number;
  /** Blocks with no qualifying exact match, credited to a provider by the pool's largest node in the epoch. */
  by_name?: number;
  /** Unordered pairs of distinct column `op` indices that shared mined block sets above chance in this epoch. */
  partial_pairs?: [number, number][];
  /**
   * For pools in this epoch's "not on our feeds" group that were previously collected (>= SETS_MIN sets in an earlier
   * counted epoch) and have a recorded `last_height`, the first block height after their last counted template
   * (`max(last_height) + 1`). Omitted when empty.
   */
  uncollected_since?: Record<string, number>;
}
/** A trailing window: `from_height` to `to_height` (the tip), both included; null when it holds no blocks. */
export interface GroupPie { label: string; from_height: number | null; to_height: number | null; tot: number; groups: TemplateGroup[] }
export interface TemplateProviders {
  columns: GroupColumn[];
  pies: GroupPie[];
  legend: { name: string; colour: string }[];
  tip_height: number | null;
  from_height: number | null;
  heights_counted: number;
}

// --- grouping -------------------------------------------------------------------------------------------------------
export type NodeKey = string;
export const nodeKey = (feed: string, pool: number | null): NodeKey => `${feed}\u0000${pool ?? ""}`;

export interface NodeRank { sets: number; templates: number; key: NodeKey }

export interface EpochGroups {
  groupOf: Map<NodeKey, number>;                     // node -> group index
  groups: { members: NodeKey[]; feeds: string[]; payers: number[] }[];
  ownerOf: Map<number, number>;                      // pool id -> group index
  feedOf: Map<string, number>;                       // feed -> group index (feedProvider: its node with the most sets)
  nodeSets: Map<NodeKey, number>;                    // node -> total distinct sets in the epoch
  /** Per pool id -> per group index, the best node (>= SETS_MIN sets) in that group paying that pool. */
  poolGroupBest: Map<number, Map<number, NodeRank>>;
}

const betterNode = (n: { sets: number; templates: number }, k: NodeKey, b: NodeRank | undefined) =>
  !b || n.sets > b.sets || (n.sets === b.sets && (n.templates > b.templates || (n.templates === b.templates && k > b.key)));

/** One epoch's template providers from its nodes and pairs (rules above). */
export function groupEpoch(nodes: readonly Omit<NodeRow, "epoch">[], pairs: readonly Omit<PairRow, "epoch">[]): EpochGroups {
  const info = new Map<NodeKey, { feed: string; pool: number | null; sets: number; templates: number }>();
  for (const n of nodes) {
    const k = nodeKey(n.feed, n.pool_id);
    const o = info.get(k) ?? { feed: n.feed, pool: n.pool_id, sets: 0, templates: 0 };
    o.sets += n.sets; o.templates += n.templates;
    info.set(k, o);
  }
  const shared = new Map<string, number>();
  for (const p of pairs) {
    const a = nodeKey(p.feed_a, p.pool_a), b = nodeKey(p.feed_b, p.pool_b);
    if (a === b) continue;
    const key = a < b ? `${a}\u0001${b}` : `${b}\u0001${a}`;
    shared.set(key, (shared.get(key) ?? 0) + p.shared);
  }
  // edges at or above the threshold
  const adj = new Map<NodeKey, Map<NodeKey, { r: number; shared: number }>>();
  for (const [key, sh] of shared) {
    const [a, b] = key.split("\u0001");
    const sa = info.get(a)?.sets ?? 0, sb = info.get(b)?.sets ?? 0;
    const small = Math.min(sa, sb);
    if (small < SETS_MIN) continue;
    const r = sh / small;
    if (r < SHARE_MIN) continue;
    if (!adj.has(a)) adj.set(a, new Map());
    if (!adj.has(b)) adj.set(b, new Map());
    adj.get(a)!.set(b, { r, shared: sh });
    adj.get(b)!.set(a, { r, shared: sh });
  }
  // every edge, joined by union-find
  const parent = new Map<NodeKey, NodeKey>();
  const find = (x: NodeKey): NodeKey => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let y = x;
    while (parent.get(y) !== r) { const nx = parent.get(y)!; parent.set(y, r); y = nx; }
    return r;
  };
  const keys = [...info.keys()].sort();
  for (const k of keys) parent.set(k, k);
  for (const [a, bs] of adj) {
    for (const b of bs.keys()) {
      if (!parent.has(b)) parent.set(b, b);
      const ra = find(a), rb = find(b);
      if (ra !== rb) parent.set(rb < ra ? ra : rb, rb < ra ? rb : ra);
    }
  }
  const index = new Map<NodeKey, number>(), groups: EpochGroups["groups"] = [], groupOf = new Map<NodeKey, number>();
  for (const k of keys) {
    const root = find(k);
    if (!index.has(root)) { index.set(root, groups.length); groups.push({ members: [], feeds: [], payers: [] }); }
    const gi = index.get(root)!;
    groupOf.set(k, gi);
    groups[gi].members.push(k);
  }
  for (const g of groups) {
    g.payers = [...new Set(g.members.map(m => info.get(m)!.pool).filter((p): p is number => p !== null))].sort((x, y) => x - y);
  }
  // a pool's blocks go to the group of its node with the most sets (then templates, then key); a feed's provider is
  // the group of its own node with the most sets, by the same order, when that node has at least SETS_MIN (below it a
  // node can't link to any other, so its group says nothing: the feed's provider is unknown)
  const ownerOf = new Map<number, number>(), feedOf = new Map<string, number>(), nodeSets = new Map<NodeKey, number>();
  const poolGroupBest = new Map<number, Map<number, NodeRank>>();
  const bestPool = new Map<number, NodeRank>();
  const bestFeed = new Map<string, NodeRank>();
  for (const k of keys) {
    const n = info.get(k)!;
    nodeSets.set(k, n.sets);
    if (betterNode(n, k, bestFeed.get(n.feed))) bestFeed.set(n.feed, { sets: n.sets, templates: n.templates, key: k });
    if (n.pool === null) continue;
    const gi = groupOf.get(k)!;
    if (betterNode(n, k, bestPool.get(n.pool))) {
      bestPool.set(n.pool, { sets: n.sets, templates: n.templates, key: k });
      ownerOf.set(n.pool, gi);
    }
    if (n.sets >= SETS_MIN) {
      let byGroup = poolGroupBest.get(n.pool);
      if (!byGroup) { byGroup = new Map(); poolGroupBest.set(n.pool, byGroup); }
      if (betterNode(n, k, byGroup.get(gi))) byGroup.set(gi, { sets: n.sets, templates: n.templates, key: k });
    }
  }
  for (const [feed, b] of bestFeed) if (b.sets >= SETS_MIN) feedOf.set(feed, groupOf.get(b.key)!);
  // a group's feeds: the feeds it is the provider of (feedOf), not every feed with some node in it, so a feed's small
  // node paying another pool doesn't list the feed under that pool's provider
  for (const [feed, gi] of feedOf) groups[gi].feeds.push(feed);
  for (const g of groups) g.feeds.sort();
  return { groupOf, groups, ownerOf, feedOf, nodeSets, poolGroupBest };
}

/** Each counted epoch's groups (groupEpoch), from the per-epoch node and pair rows. */
export function groupEpochs(nodes: readonly NodeRow[], pairs: readonly PairRow[], counted: readonly { epoch: number; heights: number }[]): Map<number, EpochGroups> {
  const nodesBy = new Map<number, NodeRow[]>(), pairsBy = new Map<number, PairRow[]>();
  for (const n of nodes) { if (!nodesBy.has(n.epoch)) nodesBy.set(n.epoch, []); nodesBy.get(n.epoch)!.push(n); }
  for (const p of pairs) { if (!pairsBy.has(p.epoch)) pairsBy.set(p.epoch, []); pairsBy.get(p.epoch)!.push(p); }
  const out = new Map<number, EpochGroups>();
  for (const c of [...counted].filter(c => c.heights > 0).sort((a, b) => a.epoch - b.epoch)) {
    out.set(c.epoch, groupEpoch(nodesBy.get(c.epoch) ?? [], pairsBy.get(c.epoch) ?? []));
  }
  return out;
}

// --- feeds of one episode -------------------------------------------------------------------------------------------
export interface FeedProviders {
  providers: number | null;          // distinct template providers among the feeds; null: the epoch isn't counted
  provider_groups: string[][];       // the feeds per provider (largest first, then in the feeds' order); feeds whose
                                     // provider is unknown in that epoch are in none
}

/**
 * The template providers of a set of feeds (an episode's pools), with one epoch's groups. No groups (the epoch has no
 * counted heights) gives null: never another epoch's groups. A feed with no node of at least SETS_MIN sets in the epoch
 * has an unknown provider and is left out (not counted as a provider of its own). Only the given feeds are listed.
 */
export function feedProviders(feeds: readonly string[], groups: EpochGroups | undefined): FeedProviders {
  if (!groups) return { providers: null, provider_groups: [] };
  const by = new Map<number, string[]>();
  for (const f of new Set(feeds)) {
    const g = groups.feedOf.get(f);
    if (g === undefined) continue;
    if (!by.has(g)) by.set(g, []);
    by.get(g)!.push(f);
  }
  const provider_groups = [...by.values()].map((fs, i) => ({ fs, i })).sort((a, b) => b.fs.length - a.fs.length || a.i - b.i).map(x => x.fs);
  return { providers: provider_groups.length, provider_groups };
}

/** One-sided 95% Wilson lower bound for `hits` out of `n` trials; 0 when `n <= 0` or `hits <= 0`. */
export function wilsonLower95(hits: number, n: number): number {
  if (n <= 0 || hits <= 0) return 0;
  const p = Math.min(1, hits / n);
  const z2 = Z95 * Z95;
  const denom = 1 + z2 / n;
  const center = p + z2 / (2 * n);
  const half = Z95 * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
  return Math.max(0, (center - half) / denom);
}

/** Whether a pool name is excluded from same-pool operator joining (unidentified or renter-chosen marketplaces). */
export function isExcludedOperatorPayer(name: string): boolean {
  const low = name.trim().toLowerCase();
  return !low || low === UNIDENTIFIED || low === "unknown" || NEVER_FOREIGN_POOLS.has(low);
}

/**
 * Operator unit of each provider group in an epoch: joins template-provider groups whose nodes pay the same identified
 * pool (excluding unidentified payers and renter-chosen marketplaces). Uses every group in `groups` (including
 * zero-block groups that bridge two providers via a shared payer). Returns `groupIndex -> canonicalOperatorRoot`.
 */
export function operatorOfGroups(groups: EpochGroups, poolNames: ReadonlyMap<number, string>): Map<number, number> {
  const n = groups.groups.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let y = x;
    while (parent[y] !== r) { const nx = parent[y]; parent[y] = r; y = nx; }
    return r;
  };
  const byPool = new Map<number, number[]>();
  for (let gi = 0; gi < n; gi++) {
    for (const pid of groups.groups[gi].payers) {
      const pname = poolNames.get(pid);
      if (pname !== undefined && isExcludedOperatorPayer(pname)) continue;
      let list = byPool.get(pid);
      if (!list) { list = []; byPool.set(pid, list); }
      list.push(gi);
    }
  }
  for (const gis of byPool.values()) {
    for (let i = 1; i < gis.length; i++) {
      const ra = find(gis[0]), rb = find(gis[i]);
      if (ra !== rb) {
        if (ra < rb) parent[rb] = ra;
        else parent[ra] = rb;
      }
    }
  }
  const out = new Map<number, number>();
  for (let gi = 0; gi < n; gi++) out.set(gi, find(gi));
  return out;
}

/**
 * Pairs of distinct operator roots that shared mined block sets above chance in one epoch: for every directed pair
 * `opX -> opY` (`opX !== opY`), `n` = non-miner blocks credited to `opX`, `a` = those blocks whose exact non-empty
 * transaction set was also carried by a qualifying node (`>= SETS_MIN` sets) of `opY`. Flags `{opX, opY}` when
 * `n >= PARTIAL_N_MIN`, `a >= PARTIAL_MATCHES_MIN`, and `wilsonLower95(a, n) > PARTIAL_SHARE_MIN`.
 */
export function partialOperatorPairs(
  opBlocks: ReadonlyMap<number, number>,
  crossMatches: ReadonlyMap<number, ReadonlyMap<number, number>>,
): [number, number][] {
  const seen = new Set<string>();
  const out: [number, number][] = [];
  for (const [opX, targets] of crossMatches) {
    const n = opBlocks.get(opX) ?? 0;
    if (n < PARTIAL_N_MIN) continue;
    for (const [opY, a] of targets) {
      if (opX === opY || a < PARTIAL_MATCHES_MIN) continue;
      if (wilsonLower95(a, n) <= PARTIAL_SHARE_MIN) continue;
      const lo = Math.min(opX, opY), hi = Math.max(opX, opY);
      const key = `${lo}:${hi}`;
      if (!seen.has(key)) { seen.add(key); out.push([lo, hi]); }
    }
  }
  return out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

// --- attribution ----------------------------------------------------------------------------------------------------
type Counter = Map<string, number>;
const inc = (m: Counter, k: string, n = 1) => m.set(k, (m.get(k) ?? 0) + n);
const mostCommon = (m: Counter): [string, number][] => [...m].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

interface Bucket {
  kind: GroupKind;
  n: number;
  proven: number;
  opRoot?: number;
  pools: Counter;            // blocks by pool name
  payers: Set<string>;
  feeds: Set<string>;
  creators: Counter;
  via: Counter;
  lead?: string;             // pies: the identity pool, listed first
}
const bucket = (kind: GroupKind): Bucket => ({ kind, n: 0, proven: 0, pools: new Map(), payers: new Set(), feeds: new Set(), creators: new Map(), via: new Map() });

function isOwnCreator(creator: string, prefixes: readonly string[]): boolean {
  return prefixes.some(p => p.length > 0 && creator.startsWith(p));
}

/** POOL_OWN_TEMPLATE_CREATORS: the DATUM template creators (name prefixes, comma-separated, default none) that are a pool's own template servers. */
export function ownCreatorPrefixes(): string[] {
  return (process.env.POOL_OWN_TEMPLATE_CREATORS ?? "").split(",").map(s => s.trim()).filter(Boolean);
}

export type BlockPlace =
  | { kind: "miner" }
  | { kind: "other"; name: typeof NOT_ON_FEEDS | typeof UNIDENTIFIED | typeof SEVERAL_PROVIDERS }
  | { kind: "producer"; group: number };

export type BlockCreditKind = "exact" | "tiebreak" | "fallback" | "miner" | "unplaced";

export interface BlockPlacement {
  place: BlockPlace | null;
  credit: BlockCreditKind;
  /** Distinct qualifying provider group indices (`>= SETS_MIN` sets) whose templates matched this block's exact tx set. */
  matchedGroups: number[];
}

/**
 * Detailed block placement (place + how it was credited + all qualifying matched provider groups), used by both
 * deriveTemplateProviders and deriveEvidence so coalition counts and proven-block coverage agree everywhere.
 */
export function placeBlockDetailed(
  b: BlockRow,
  groups: EpochGroups | undefined,
  prefixes: readonly string[],
  matched?: readonly NodeKey[],
): BlockPlacement {
  if (b.creator && !isOwnCreator(b.creator, prefixes)) return { place: { kind: "miner" }, credit: "miner", matchedGroups: [] };
  if (!groups) return { place: b.pool_id === null ? { kind: "other", name: UNIDENTIFIED } : null, credit: "unplaced", matchedGroups: [] };
  const hit = new Set<number>();
  if (matched && matched.length > 0) {
    for (const k of matched) {
      if ((groups.nodeSets.get(k) ?? 0) < SETS_MIN) continue;
      const gi = groups.groupOf.get(k);
      if (gi !== undefined) hit.add(gi);
    }
  }
  const matchedGroups = [...hit].sort((a, b) => a - b);
  if (matchedGroups.length === 1) {
    return { place: { kind: "producer", group: matchedGroups[0] }, credit: "exact", matchedGroups };
  }
  if (matchedGroups.length > 1) {
    if (b.pool_id !== null) {
      const byGroup = groups.poolGroupBest.get(b.pool_id);
      if (byGroup) {
        let bestGi: number | undefined;
        let best: NodeRank | undefined;
        for (const gi of matchedGroups) {
          const cand = byGroup.get(gi);
          if (cand && betterNode(cand, cand.key, best)) { best = cand; bestGi = gi; }
        }
        if (bestGi !== undefined) return { place: { kind: "producer", group: bestGi }, credit: "tiebreak", matchedGroups };
      }
    }
    return { place: { kind: "other", name: SEVERAL_PROVIDERS }, credit: "unplaced", matchedGroups };
  }
  if (b.pool_id === null) return { place: { kind: "other", name: UNIDENTIFIED }, credit: "unplaced", matchedGroups: [] };
  const gi = groups.ownerOf.get(b.pool_id);
  return gi === undefined
    ? { place: { kind: "other", name: NOT_ON_FEEDS }, credit: "unplaced", matchedGroups: [] }
    : { place: { kind: "producer", group: gi }, credit: "fallback", matchedGroups: [] };
}

/**
 * Where a block counts (the rules above: miner, matched provider, fallback, other), with its epoch's groups and
 * optional exact-match `(feed, pool_id)` nodes. null: the block's pool needs its epoch's groups and there are none.
 * One rule for /api/template-providers and the evidence behind it (lib/providersEvidence.ts), so their block counts
 * can't differ.
 */
export function placeBlock(
  b: BlockRow,
  groups: EpochGroups | undefined,
  prefixes: readonly string[],
  matched?: readonly NodeKey[],
): BlockPlace | null {
  return placeBlockDetailed(b, groups, prefixes, matched).place;
}

/** A pool's name (pools.name), or "pool <id>" for an id the pool list no longer has. */
export const poolNameOf = (id: number, poolNames: ReadonlyMap<number, string>): string => poolNames.get(id) ?? `pool ${id}`;

/** The name a block's pool is counted under: the pool list's, else the block's own, else "unidentified". */
export function blockPoolLabel(b: BlockRow, poolNames: ReadonlyMap<number, string>): string {
  return b.pool_id !== null ? poolNames.get(b.pool_id) ?? b.pool ?? poolNameOf(b.pool_id, poolNames) : b.pool ?? UNIDENTIFIED;
}

/** Template providers: columns per epoch, pies per range, legend (rules above). */
export function deriveTemplateProviders(input: ProviderInputs): TemplateProviders | null {
  return attribute(input)?.providers ?? null;
}

/** A block's template provider as the "All" pie groups it: one key per provider across epochs (rules above). */
export interface BlockProviders {
  /** height -> group key, for every block placed (blocks before the first counted epoch aren't) */
  keyOf: Map<number, string>;
  /** group key -> the "All" pie's group (name, kind, pools by blocks) */
  groups: Map<string, TemplateGroup>;
}

/** Each block's template provider, by the same placement as the Template providers "All" pie (one rule, never two). */
export function blockProviders(input: ProviderInputs): BlockProviders | null {
  const a = attribute(input);
  if (!a) return null;
  const keyOf = new Map<number, string>();
  for (const b of a.blocks) {
    const k = a.blockKey(b);
    if (k !== null) keyOf.set(b.height, k);
  }
  return { keyOf, groups: a.allGroups };
}

function attribute(input: ProviderInputs): {
  providers: TemplateProviders;
  blocks: BlockRow[];
  blockKey: (b: BlockRow) => string | null;
  allGroups: Map<string, TemplateGroup>;
} | null {
  const prefixes = input.ownCreatorPrefixes ?? [];
  const counted = [...input.counted].filter(c => c.heights > 0).sort((a, b) => a.epoch - b.epoch);
  if (counted.length === 0) return null;
  const grouping = groupEpochs(input.nodes, input.pairs, counted);
  const opByEpoch = new Map<number, Map<number, number>>();
  for (const [e, eg] of grouping) opByEpoch.set(e, operatorOfGroups(eg, input.poolNames));
  const lastCounted = counted[counted.length - 1].epoch;
  const firstHeight = counted[0].epoch * EPOCH_BLOCKS;

  const name = (id: number) => poolNameOf(id, input.poolNames);
  const blocks = input.blocks.filter(b => b.height >= firstHeight).sort((a, b) => a.height - b.height);
  const tip = blocks.length ? blocks[blocks.length - 1].height : null;
  const epochOf = (h: number) => {
    const e = Math.floor(h / EPOCH_BLOCKS);
    return grouping.has(e) ? e : e > lastCounted ? lastCounted : null;
  };
  const poolLabel = (b: BlockRow) => blockPoolLabel(b, input.poolNames);

  /** Which bucket a block goes to (placeBlockDetailed), keyed for aggregation. `lead` = the pie identity (null in columns). */
  type Place = { key: string; kind: GroupKind; epoch?: number; group?: number; credit: BlockCreditKind; matchedGroups: number[] };
  const place = (b: BlockRow): Place | null => {
    const e = epochOf(b.height);
    const { place: p, credit, matchedGroups } = placeBlockDetailed(b, e === null ? undefined : grouping.get(e), prefixes, input.blockMatches?.get(b.height));
    if (!p) return null;
    if (p.kind === "miner") return { key: "m", kind: "miner", credit, matchedGroups };
    if (p.kind === "other") return { key: `x:${p.name}`, kind: "other", credit, matchedGroups };
    return { key: `g:${e}:${p.group}`, kind: "producer", epoch: e!, group: p.group, credit, matchedGroups };
  };
  const addTo = (bk: Bucket, b: BlockRow, p: Place) => {
    bk.n++;
    if (p.credit === "exact") bk.proven++;
    if (p.kind === "miner") { inc(bk.creators, b.creator!); inc(bk.via, poolLabel(b)); return; }
    if (p.kind === "other") { if (b.pool_id !== null) inc(bk.via, poolLabel(b)); return; }
    if (bk.opRoot === undefined) bk.opRoot = opByEpoch.get(p.epoch!)!.get(p.group!);
    inc(bk.pools, poolLabel(b));
    const g = grouping.get(p.epoch!)!.groups[p.group!];
    for (const id of g.payers) bk.payers.add(name(id));
    for (const f of g.feeds) bk.feeds.add(f);
  };

  // Per counted epoch: for each identified pool with >= SETS_MIN sets, track its highest counted template height
  // so any later epoch where that pool falls into "not on our feeds" can report the exact height it stopped appearing.
  const epochPoolStats = new Map<number, Map<string, { sets: number; maxHeight: number | null }>>();
  for (const n of input.nodes) {
    if (n.pool_id === null) continue;
    const pname = name(n.pool_id);
    let byPool = epochPoolStats.get(n.epoch);
    if (!byPool) { byPool = new Map(); epochPoolStats.set(n.epoch, byPool); }
    const cur = byPool.get(pname) ?? { sets: 0, maxHeight: null };
    cur.sets += n.sets;
    if (typeof n.last_height === "number" && Number.isFinite(n.last_height)) {
      if (cur.maxHeight === null || n.last_height > cur.maxHeight) cur.maxHeight = n.last_height;
    }
    byPool.set(pname, cur);
  }

  // columns: per counted epoch, plus the tip's epoch while it isn't counted yet (its blocks use the last counted
  // epoch's groups, as in the pies)
  const colBuckets: {
    label: string; title: string; buckets: Map<string, Bucket>; tot: number;
    proven: number; tiebreak: number; byName: number; partialRootPairs: [number, number][];
    uncollectedSince?: Record<string, number>;
  }[] = [];
  const timeOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const fmt = (h: number) => h.toLocaleString("en-US");
  const priorLastHeight = new Map<string, number>();
  let nextCountedIdx = 0;
  const makeColumn = (rows: BlockRow[], label: string, title: string, epoch: number) => {
    while (nextCountedIdx < counted.length && counted[nextCountedIdx].epoch < epoch) {
      const stats = epochPoolStats.get(counted[nextCountedIdx++].epoch);
      if (stats) {
        for (const [pname, st] of stats) {
          if (st.sets >= SETS_MIN && st.maxHeight !== null) {
            const prev = priorLastHeight.get(pname);
            if (prev === undefined || st.maxHeight > prev) priorLastHeight.set(pname, st.maxHeight);
          }
        }
      }
    }
    const buckets = new Map<string, Bucket>();
    const opBlocks = new Map<number, number>();
    const crossMatches = new Map<number, Map<number, number>>();
    let tot = 0, proven = 0, tiebreak = 0, byName = 0;
    const ops = opByEpoch.get(epoch);
    for (const b of rows) {
      const p = place(b);
      if (!p) continue;
      tot++;
      if (p.credit === "exact") proven++;
      else if (p.credit === "tiebreak") tiebreak++;
      else if (p.credit === "fallback") byName++;
      if (!buckets.has(p.key)) buckets.set(p.key, bucket(p.kind));
      addTo(buckets.get(p.key)!, b, p);
      if (p.kind === "producer" && p.epoch === epoch && ops) {
        const opX = ops.get(p.group!)!;
        opBlocks.set(opX, (opBlocks.get(opX) ?? 0) + 1);
        if (p.matchedGroups.length > 0) {
          const otherOps = new Set<number>();
          for (const mg of p.matchedGroups) {
            const opY = ops.get(mg);
            if (opY !== undefined && opY !== opX) otherOps.add(opY);
          }
          if (otherOps.size > 0) {
            let row = crossMatches.get(opX);
            if (!row) { row = new Map(); crossMatches.set(opX, row); }
            for (const opY of otherOps) row.set(opY, (row.get(opY) ?? 0) + 1);
          }
        }
      }
    }
    const partialRootPairs = ops ? partialOperatorPairs(opBlocks, crossMatches) : [];
    const notOnFeeds = buckets.get(`x:${NOT_ON_FEEDS}`);
    let uncollectedSince: Record<string, number> | undefined;
    if (notOnFeeds) {
      for (const [pname] of notOnFeeds.via) {
        const lastH = priorLastHeight.get(pname);
        if (lastH !== undefined) {
          (uncollectedSince ??= {})[pname] = lastH + 1;
        }
      }
    }
    colBuckets.push({ label, title, buckets, tot, proven, tiebreak, byName, partialRootPairs, uncollectedSince });
  };
  const columnEpochs = counted.map(c => c.epoch);
  if (tip !== null && Math.floor(tip / EPOCH_BLOCKS) > lastCounted) columnEpochs.push(Math.floor(tip / EPOCH_BLOCKS));
  for (const epoch of columnEpochs) {
    const lo = epoch * EPOCH_BLOCKS, hi = lo + EPOCH_BLOCKS - 1;
    const rows = blocks.filter(b => b.height >= lo && b.height <= hi);
    if (rows.length === 0) continue;
    const last = rows[rows.length - 1];
    const title = `blocks ${fmt(lo)}–${fmt(hi)}${last.height < hi ? ` (to ${fmt(last.height)} so far)` : ""}, ${timeOf(rows[0].time_ms)} to ${timeOf(last.time_ms)}`;
    makeColumn(rows, fmt(lo), title, epoch);
  }

  // colours: the lead pools (most blocks in each column's producer groups), top 8 over all columns
  const isUnknown = (p: string) => p === UNIDENTIFIED || p.toLowerCase() === "unknown";
  const leadOf = (bk: Bucket) => {
    const ps = mostCommon(bk.pools).map(([p]) => p);
    return ps.find(p => bk.payers.has(p)) ?? [...bk.payers].sort()[0] ?? ps.find(p => !isUnknown(p)) ?? [...bk.feeds].sort()[0];
  };
  const totBy: Counter = new Map();
  for (const c of colBuckets) for (const bk of c.buckets.values()) if (bk.kind === "producer") { const l = leadOf(bk); if (l) inc(totBy, l, bk.n); }
  const leads = new Map<string, string>();
  for (const [p] of mostCommon(totBy).slice(0, PALETTE.length)) leads.set(p, PALETTE[leads.size]);
  const identOf = (pools: string[]) => pools.find(p => leads.has(p)) ?? pools[0];

  const out = (bk: Bucket, otherName?: string, forColumn = false): TemplateGroup => {
    if (bk.kind === "miner") {
      return { name: "Miner-built", n: bk.n, colour: MINER_COLOUR, hatched: false, pools: ["Miner-built templates"], payers: [],
        feeds: [], kind: "miner", creators: mostCommon(bk.creators).slice(0, CREATORS_MAX), via: mostCommon(bk.via) };
    }
    if (bk.kind === "other") {
      return { name: otherName!, n: bk.n, colour: OTHER_COLOUR, hatched: false, pools: [otherName!], payers: [], feeds: [],
        kind: "other", creators: [], via: mostCommon(bk.via) };
    }
    let pools = mostCommon(bk.pools).map(([p]) => p);
    if (bk.lead && pools.includes(bk.lead)) pools = [bk.lead, ...pools.filter(p => p !== bk.lead)];
    const pool_n = pools.map(p => bk.pools.get(p) ?? 0);
    const payers = [...bk.payers].sort();
    const feeds = [...bk.feeds].sort();
    const label = bk.lead && (payers.includes(bk.lead) || pools.includes(bk.lead))
      ? bk.lead
      : pools.find(p => payers.includes(p)) ?? payers[0] ?? pools.find(p => !isUnknown(p)) ?? feeds[0] ?? UNIDENTIFIED;
    const namedPools = [label, ...pools.filter(p => p !== label && !isUnknown(p))];
    const k = identOf(namedPools);
    const extra = payers.filter(p => p !== label).length;
    return { name: label + (extra > 0 ? ` +${extra}` : ""), n: bk.n, colour: leads.get(k) ?? GREY, hatched: payers.length > 1,
      pools, payers, feeds, kind: "producer", creators: [], via: [], pool_n,
      ...(forColumn ? { proven_n: bk.proven } : {}) };
  };
  const finish = (buckets: Map<string, Bucket>, otherLast: boolean): TemplateGroup[] => {
    const gs = [...buckets].map(([key, bk]) => out(bk, key.startsWith("x:") ? key.slice(2) : undefined, false));
    return gs.sort((a, b) => (otherLast ? (a.kind === "other" ? 1 : 0) - (b.kind === "other" ? 1 : 0) : 0) || b.n - a.n);
  };
  const columns: GroupColumn[] = colBuckets.map(c => {
    const entries = [...c.buckets].map(([key, bk]) => ({
      g: out(bk, key.startsWith("x:") ? key.slice(2) : undefined, true),
      opRoot: bk.opRoot,
    }));
    entries.sort((a, b) => ((a.g.kind === "other" ? 1 : 0) - (b.g.kind === "other" ? 1 : 0)) || b.g.n - a.g.n);
    // dense 0-based operator index per column, in sorted group order
    const denseOf = new Map<number, number>();
    for (const e of entries) {
      if (e.g.kind !== "producer" || e.opRoot === undefined) continue;
      let idx = denseOf.get(e.opRoot);
      if (idx === undefined) { idx = denseOf.size; denseOf.set(e.opRoot, idx); }
      e.g.op = idx;
    }
    const partialPairs: [number, number][] = [];
    for (const [ra, rb] of c.partialRootPairs) {
      const a = denseOf.get(ra), b = denseOf.get(rb);
      if (a === undefined || b === undefined || a === b) continue;
      partialPairs.push(a < b ? [a, b] : [b, a]);
    }
    partialPairs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    return {
      label: c.label,
      title: c.title,
      tot: c.tot,
      groups: entries.map(e => e.g),
      proven: c.proven,
      tiebreak: c.tiebreak,
      by_name: c.byName,
      ...(partialPairs.length > 0 ? { partial_pairs: partialPairs } : {}),
      ...(c.uncollectedSince ? { uncollected_since: c.uncollectedSince } : {}),
    };
  });

  // pies: each block with its own epoch's groups, aggregated across epochs by each group's identity: the first of its
  // pools (most blocks first, over all its blocks) that has a colour, else its lead pool. So a provider is one slice
  // with its columns' colour, and a pool's provider keeps its slice from epoch to epoch.
  const groupPools = new Map<string, Counter>();
  for (const b of blocks) {
    const p = place(b);
    if (p?.kind !== "producer") continue;
    const k = `${p.epoch}:${p.group}`;
    if (!groupPools.has(k)) groupPools.set(k, new Map());
    inc(groupPools.get(k)!, poolLabel(b));
  }
  const identity = new Map([...groupPools].map(([k, c]) => {
    const [es, gs] = k.split(":");
    const g = grouping.get(Number(es))!.groups[Number(gs)];
    const payers = g.payers.map(name).sort();
    const ps = mostCommon(c).map(([p]) => p);
    const lead = ps.find(p => payers.includes(p)) ?? payers[0] ?? ps.find(p => !isUnknown(p)) ?? g.feeds[0] ?? UNIDENTIFIED;
    return [k, identOf([lead, ...ps.filter(p => p !== lead && !isUnknown(p))])];
  }));
  let allGroups = new Map<string, TemplateGroup>();
  const pies: GroupPie[] = PIE_RANGES.map(({ blocks: n, label }) => {
    const buckets = new Map<string, Bucket>();
    let tot = 0;
    let from: number | null = null, to: number | null = null;
    for (const b of blocks) {
      if (n !== null && tip !== null && b.height <= tip - n) continue;
      const p = place(b);
      if (!p) continue;
      tot++;
      if (from === null) from = b.height;
      to = b.height;
      let key = p.key;
      let lead: string | undefined;
      if (p.kind === "producer") {
        lead = identity.get(`${p.epoch}:${p.group}`)!;
        key = `g:${lead}`;
      }
      if (!buckets.has(key)) buckets.set(key, { ...bucket(p.kind), lead });
      addTo(buckets.get(key)!, b, p);
    }
    if (n === null) allGroups = new Map([...buckets].map(([k, bk]) => [k, out(bk, k.startsWith("x:") ? k.slice(2) : undefined)]));
    return { label, from_height: from, to_height: to, tot, groups: finish(buckets, false) };
  });

  // legend: coloured leads, miner-built, others; by share of the default (2,016-block) pie
  const share: Counter = new Map();
  const defaultPie = pies[PIE_RANGES.findIndex(r => r.blocks === DEFAULT_PIE_BLOCKS)];
  for (const g of defaultPie.groups) inc(share, g.kind === "miner" ? "\u0000miner" : g.kind === "other" ? "\u0000other" : identOf(g.pools), g.n);
  const items: { name: string; colour: string; s: number }[] = [
    ...[...leads].map(([k, c]) => ({ name: k, colour: c, s: share.get(k) ?? 0 })),
    { name: "miner-built templates", colour: MINER_COLOUR, s: share.get("\u0000miner") ?? 0 },
    { name: "others", colour: GREY, s: -1 },
  ];
  const legend = items.map((x, i) => ({ ...x, i })).sort((a, b) => b.s - a.s || a.i - b.i).map(({ name, colour }) => ({ name, colour }));

  const blockKey = (b: BlockRow): string | null => {
    const p = place(b);
    if (!p) return null;
    return p.kind === "producer" ? `g:${identity.get(`${p.epoch}:${p.group}`)!}` : p.key;
  };

  return {
    providers: {
      columns, pies, legend, tip_height: tip, from_height: blocks.length ? blocks[0].height : null,
      heights_counted: counted.reduce((s, c) => s + c.heights, 0),
    },
    blocks, blockKey, allGroups,
  };
}
