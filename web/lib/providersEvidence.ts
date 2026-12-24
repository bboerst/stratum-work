/**
 * The evidence behind one difficulty epoch's template providers, for /api/template-providers/evidence and the text
 * page built from it (/llms/providers, lib/providersGuide.ts): the nodes (a feed together with the pool its templates
 * pay), the providers as the site's rule forms them, and every pair of nodes with the transaction sets both received.
 * docs/methodology.md, "Template providers", has the rules.
 *
 * Nothing here is a second rule: the rows are the ones /api/template-providers groups (lib/db/template-providers.ts),
 * the providers are groupEpoch's and a block counts where placeBlock puts it (lib/templateProviders.ts). Never a
 * payout script or address: a node is named by its feed and its pool only.
 *
 * POOL_BLACKLIST hides live work only (docs/methodology.md, "Pools excluded from the live site"), so excluded pools
 * are counted here like any other, as in /api/template-providers: the sets are counted per height once its receive
 * window has closed (history).
 *
 * Cached per epoch and per process, in the pattern of lib/forksSummary.ts: computed once per SUMMARY_MS and served
 * stale while a refresh runs, up to STALE_MAX_MS old (then the request waits for the new one). A complete epoch (every
 * height counted, every block stored) doesn't change, so its result is kept for FINAL_MS, and its age is no reason to
 * wait. It is still read again then, since history can be re-counted (a backfill after the pool list changed).
 */
import { enableHistoricalData } from "./db/blocks";
import { getEpochEvidenceInputs, type EpochEvidenceInputs } from "./db/template-providers";
import { getBestTipHeight } from "./db/unknown-parents";
import {
  CREATORS_MAX, EPOCH_BLOCKS, SETS_MIN, SHARE_MIN, blockPoolLabel, groupEpoch, nodeKey, operatorOfGroups,
  ownCreatorPrefixes, partialOperatorPairs, placeBlockDetailed, poolNameOf, NOT_ON_FEEDS, SEVERAL_PROVIDERS,
  UNIDENTIFIED, type GroupColumn, type NodeKey, type TemplateGroup,
} from "./templateProviders";
import { coalition, type ThresholdCoalition } from "./cooperate";

export const SUMMARY_MS = 5 * 60_000;
export const STALE_MAX_MS = 3 * SUMMARY_MS;
export const FINAL_MS = 60 * 60_000;
const TIP_MS = 60_000;
const ENTRIES_MAX = 1024;                          // more than there are epochs, so asking for each in turn stays cached

export interface EvidenceNode {
  feed: string;
  pool: string | null;               // the pool the feed's templates pay or name; null: unidentified
  sets: number;                      // distinct non-empty transaction sets, counted per height
  templates: number;
  provider: number;                  // index into providers
}
export interface EvidenceProvider {
  feeds: string[];                   // the feeds it is the provider of (a feed's node with the most sets decides)
  payers: string[];                  // the pools its templates pay
  nodes: number[];                   // indices into nodes
  blocks: number;                    // the epoch's blocks counted for it
  block_pools: { pool: string; blocks: number }[];
}
/** [a, b, shared, share]: node indices (a < b), the sets both received, and that as a share of the smaller node's sets. */
export type EvidencePair = [number, number, number, number];
export const PAIR_FIELDS = ["a", "b", "shared", "share"] as const;

export interface EvidenceThreshold {
  k: number | null;
  lo: number | null;
  hi: number | null;
  unplaced_lo: number | null;
  unplaced_hi: number | null;
  partial_lo: number | null;
  proven_lo: number | null;
  proven_hi: number | null;
  top: number;
  top_minus_one: number;
  margin_blocks: number | null;
  margin_pct: number | null;
}

export interface EvidenceCoalition {
  operators: number;
  partial_pairs: number;
  k50: EvidenceThreshold;
  k33: EvidenceThreshold;
  proven: number;
  tiebreak: number;
  by_name: number;
  miner_built: number;
  unplaced: number;
}

export interface ProvidersEvidence {
  epoch: number;
  first_height: number;
  last_height: number;
  heights_counted: number;           // of EPOCH_BLOCKS
  blocks: number;                    // the epoch's blocks on the active chain
  complete: boolean;                 // every height counted and every block stored: the result is final
  first_block_ms: number | null;     // header times of the epoch's first and last block so far
  last_block_ms: number | null;
  tip_height: number | null;         // our tip when this was computed
  generated_at: number;              // when this was computed (ms)
  share_min: number;                 // the rule: two nodes share a provider at this share of the smaller node's sets,
  sets_min: number;                  // both having at least this many
  nodes: EvidenceNode[];
  providers: EvidenceProvider[];
  other_blocks: { miner_built: number; not_on_our_feeds: number; unidentified: number; several_providers?: number };
  coalition?: EvidenceCoalition;
  pair_fields: typeof PAIR_FIELDS;
  pairs: EvidencePair[];             // every pair that shares at least one set, the largest share first
}

export interface EvidenceInputs extends EpochEvidenceInputs {
  epoch: number;
  tip_height: number | null;
  generated_at: number;
  ownCreatorPrefixes?: readonly string[];
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The share of the smaller node's sets, rounded down to 4 places (so a share shown at the bar is at the bar). */
export function shareOf(shared: number, setsA: number, setsB: number): number {
  const small = Math.min(setsA, setsB);
  return small > 0 ? Math.floor((shared * 10_000) / small) / 10_000 : 0;
}

/** One epoch's evidence from its rows and blocks (pure; the rules are groupEpoch's and placeBlock's). */
export function deriveEvidence(input: EvidenceInputs): ProvidersEvidence {
  const prefixes = input.ownCreatorPrefixes ?? [];
  const groups = groupEpoch(input.nodes, input.pairs);
  const first_height = input.epoch * EPOCH_BLOCKS, last_height = first_height + EPOCH_BLOCKS - 1;
  const blocks = input.blocks.filter(b => b.height >= first_height && b.height <= last_height);

  // the nodes, summed per (feed, pool) as groupEpoch sums them
  const info = new Map<NodeKey, { feed: string; pool: number | null; name: string | null; sets: number; templates: number }>();
  for (const n of input.nodes) {
    const k = nodeKey(n.feed, n.pool_id);
    const o = info.get(k) ?? { feed: n.feed, pool: n.pool_id, name: n.pool_id === null ? null : poolNameOf(n.pool_id, input.poolNames), sets: 0, templates: 0 };
    o.sets += n.sets; o.templates += n.templates;
    info.set(k, o);
  }

  // blocks per group, coverage, and cross-operator exact matches (same rule as deriveTemplateProviders)
  const ops = operatorOfGroups(groups, input.poolNames);
  const counted = groups.groups.map(() => new Map<string, number>());
  const provenPerGroup = groups.groups.map(() => 0);
  const other_blocks: ProvidersEvidence["other_blocks"] = { miner_built: 0, not_on_our_feeds: 0, unidentified: 0 };
  const minerCreators = new Map<string, number>();
  const notOnFeedsVia = new Map<string, number>();
  const severalVia = new Map<string, number>();
  const opBlocks = new Map<number, number>();
  const crossMatches = new Map<number, Map<number, number>>();
  let proven = 0, tiebreak = 0, byName = 0;
  for (const b of blocks) {
    const { place: p, credit, matchedGroups } = placeBlockDetailed(b, groups, prefixes, input.blockMatches?.get(b.height));
    if (!p) continue;
    if (credit === "exact") proven++;
    else if (credit === "tiebreak") tiebreak++;
    else if (credit === "fallback") byName++;
    if (p.kind === "miner") {
      other_blocks.miner_built++;
      if (b.creator) minerCreators.set(b.creator, (minerCreators.get(b.creator) ?? 0) + 1);
    } else if (p.kind === "other") {
      const label = b.pool_id !== null ? blockPoolLabel(b, input.poolNames) : null;
      if (p.name === NOT_ON_FEEDS) {
        other_blocks.not_on_our_feeds++;
        if (label) notOnFeedsVia.set(label, (notOnFeedsVia.get(label) ?? 0) + 1);
      } else if (p.name === SEVERAL_PROVIDERS) {
        other_blocks.several_providers = (other_blocks.several_providers ?? 0) + 1;
        if (label) severalVia.set(label, (severalVia.get(label) ?? 0) + 1);
      } else {
        other_blocks.unidentified++;
      }
    } else {
      const m = counted[p.group], label = blockPoolLabel(b, input.poolNames);
      m.set(label, (m.get(label) ?? 0) + 1);
      if (credit === "exact") provenPerGroup[p.group]++;
      const opX = ops.get(p.group)!;
      opBlocks.set(opX, (opBlocks.get(opX) ?? 0) + 1);
      if (matchedGroups.length > 0) {
        const otherOps = new Set<number>();
        for (const mg of matchedGroups) {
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
  const partialRootPairs = partialOperatorPairs(opBlocks, crossMatches);

  // build the matching column shape for cooperate.ts so coalition counts agree identically with /api/template-providers
  const denseOf = new Map<number, number>();
  const colGroups: TemplateGroup[] = [];
  for (let i = 0; i < groups.groups.length; i++) {
    const n = [...counted[i].values()].reduce((s, v) => s + v, 0);
    if (n <= 0) continue;
    const opRoot = ops.get(i)!;
    let opIdx = denseOf.get(opRoot);
    if (opIdx === undefined) { opIdx = denseOf.size; denseOf.set(opRoot, opIdx); }
    colGroups.push({
      name: `g${i}`, n, colour: "", hatched: false, pools: [...counted[i].keys()],
      payers: groups.groups[i].payers.map(id => poolNameOf(id, input.poolNames)).sort(),
      feeds: groups.groups[i].feeds, kind: "producer", creators: [], via: [], op: opIdx, proven_n: provenPerGroup[i],
    });
  }
  if (other_blocks.miner_built > 0) {
    colGroups.push({
      name: "Miner-built", n: other_blocks.miner_built, colour: "", hatched: false, pools: [], payers: [], feeds: [],
      kind: "miner", creators: [...minerCreators].sort((a, b) => b[1] - a[1] || byText(a[0], b[0])).slice(0, CREATORS_MAX), via: [],
    });
  }
  if (other_blocks.not_on_our_feeds > 0) {
    colGroups.push({
      name: NOT_ON_FEEDS, n: other_blocks.not_on_our_feeds, colour: "", hatched: false, pools: [], payers: [], feeds: [],
      kind: "other", creators: [], via: [...notOnFeedsVia].sort((a, b) => b[1] - a[1] || byText(a[0], b[0])),
    });
  }
  if ((other_blocks.several_providers ?? 0) > 0) {
    colGroups.push({
      name: SEVERAL_PROVIDERS, n: other_blocks.several_providers!, colour: "", hatched: false, pools: [], payers: [], feeds: [],
      kind: "other", creators: [], via: [...severalVia].sort((a, b) => b[1] - a[1] || byText(a[0], b[0])),
    });
  }
  if (other_blocks.unidentified > 0) {
    colGroups.push({
      name: UNIDENTIFIED, n: other_blocks.unidentified, colour: "", hatched: false, pools: [], payers: [], feeds: [],
      kind: "other", creators: [], via: [],
    });
  }
  const partial_pairs: [number, number][] = [];
  for (const [ra, rb] of partialRootPairs) {
    const a = denseOf.get(ra), b = denseOf.get(rb);
    if (a === undefined || b === undefined || a === b) continue;
    partial_pairs.push(a < b ? [a, b] : [b, a]);
  }
  const colShape: Pick<GroupColumn, "tot" | "groups" | "proven" | "tiebreak" | "by_name" | "partial_pairs"> = {
    tot: blocks.length, groups: colGroups, proven, tiebreak, by_name: byName, partial_pairs,
  };
  const co = coalition(colShape);
  const toThreshold = (t: ThresholdCoalition): EvidenceThreshold => ({
    k: t.k, lo: t.lo, hi: t.hi, unplaced_lo: t.unplacedLo, unplaced_hi: t.unplacedHi,
    partial_lo: t.partialLo, proven_lo: t.provenLo, proven_hi: t.provenHi,
    top: t.top, top_minus_one: t.topMinusOne, margin_blocks: t.marginBlocks,
    margin_pct: t.marginPct === null ? null : Math.round(t.marginPct * 100) / 100,
  });
  const coalitionOut: EvidenceCoalition = {
    operators: co.operators,
    partial_pairs: co.partialPairs,
    k50: toThreshold(co.k50),
    k33: toThreshold(co.k33),
    proven,
    tiebreak,
    by_name: byName,
    miner_built: co.minerBuilt,
    unplaced: co.notCollected + co.several + co.unidentified,
  };

  // providers: most blocks first, then most sets on one node, then by node key; nodes: most sets first
  const most = (a: [string, number], b: [string, number]) => b[1] - a[1] || byText(a[0], b[0]);
  const draft = groups.groups.map((g, i) => {
    const block_pools = [...counted[i]].sort(most).map(([pool, n]) => ({ pool, blocks: n }));
    return {
      members: g.members, feeds: g.feeds, payers: g.payers.map(id => poolNameOf(id, input.poolNames)).sort(),
      blocks: block_pools.reduce((s, p) => s + p.blocks, 0), block_pools,
      sets: Math.max(...g.members.map(m => info.get(m)!.sets)), first: g.members[0],
    };
  }).sort((a, b) => b.blocks - a.blocks || b.sets - a.sets || byText(a.first, b.first));
  const providerOf = new Map<NodeKey, number>();
  draft.forEach((p, i) => { for (const m of p.members) providerOf.set(m, i); });
  const keys = [...info.keys()].sort((a, b) => {
    const x = info.get(a)!, y = info.get(b)!;
    return y.sets - x.sets || y.templates - x.templates || byText(a, b);
  });
  const indexOf = new Map(keys.map((k, i) => [k, i]));
  const nodes = keys.map((k): EvidenceNode => {
    const n = info.get(k)!;
    return { feed: n.feed, pool: n.name, sets: n.sets, templates: n.templates, provider: providerOf.get(k)! };
  });
  const providers = draft.map((p): EvidenceProvider => ({
    feeds: p.feeds, payers: p.payers, nodes: p.members.map(m => indexOf.get(m)!).sort((a, b) => a - b),
    blocks: p.blocks, block_pools: p.block_pools,
  }));

  // pairs: summed per unordered pair as groupEpoch sums them; those that share nothing are left out
  const shared = new Map<string, number>();
  for (const p of input.pairs) {
    const a = indexOf.get(nodeKey(p.feed_a, p.pool_a)), b = indexOf.get(nodeKey(p.feed_b, p.pool_b));
    if (a === undefined || b === undefined || a === b) continue;
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    shared.set(key, (shared.get(key) ?? 0) + p.shared);
  }
  const pairs = [...shared].filter(([, n]) => n > 0).map(([key, n]): EvidencePair => {
    const [a, b] = key.split(",").map(Number);
    return [a, b, n, shareOf(n, nodes[a].sets, nodes[b].sets)];
  }).sort((x, y) => y[3] - x[3] || y[2] - x[2] || x[0] - y[0] || x[1] - y[1]);

  return {
    epoch: input.epoch, first_height, last_height, heights_counted: input.heights, blocks: blocks.length,
    complete: input.heights >= EPOCH_BLOCKS && blocks.length >= EPOCH_BLOCKS,
    first_block_ms: blocks.length ? blocks[0].time_ms : null,
    last_block_ms: blocks.length ? blocks[blocks.length - 1].time_ms : null,
    tip_height: input.tip_height, generated_at: input.generated_at,
    share_min: SHARE_MIN, sets_min: SETS_MIN,
    nodes, providers, other_blocks, coalition: coalitionOut, pair_fields: PAIR_FIELDS, pairs,
  };
}

// --- which epoch ----------------------------------------------------------------------------------------------------
/** An epoch by number, the one our tip is in ("current"), or the one before it ("last": the last full epoch). */
export type EpochSelector = number | "current" | "last";

/** ?epoch=: a number, "current" or "last" (the default); null for anything else. */
export function parseEpoch(value: string | null): EpochSelector | null {
  if (value === null || value === "" || value === "last") return "last";
  if (value === "current") return "current";
  return /^\d{1,7}$/.test(value) ? Number(value) : null;
}

interface Result { evidence: ProvidersEvidence | null; at: number }   // null: the epoch has no counted heights
interface Entry { at: number; promise: Promise<Result>; settled: Result | null; fallback: Result | null }
// On globalThis: Next.js bundles the API route and the text page separately, each with its own copy of this module, and
// one cache per process is the point. Tests delete it to start cold.
const store = globalThis as { __providersEvidence?: { epochs: Map<number, Entry>; tip: { at: number; promise: Promise<number | null> } | null } };
const cache = (store.__providersEvidence ??= { epochs: new Map(), tip: null });

/** Our tip, read at most once per TIP_MS: which epochs "current" and "last" are. A failed read isn't kept. */
function tipHeight(): Promise<number | null> {
  const now = Date.now();
  if (!cache.tip || now - cache.tip.at > TIP_MS) {
    const promise = getBestTipHeight();
    cache.tip = { at: now, promise };
    promise.catch(() => { if (cache.tip?.promise === promise) cache.tip = null; });
  }
  return cache.tip.promise;
}

async function compute(epoch: number): Promise<Result> {
  // the tip before the rows: a block stored in between is in the rows, and the tip is raised to it
  const tip = await getBestTipHeight();
  const inputs = await getEpochEvidenceInputs(epoch, []);
  if (!inputs) return { evidence: null, at: Date.now() };
  const top = inputs.blocks.length ? inputs.blocks[inputs.blocks.length - 1].height : null;
  const tip_height = tip === null ? top : top === null ? tip : Math.max(tip, top);
  const at = Date.now();
  return { evidence: deriveEvidence({ ...inputs, epoch, tip_height, generated_at: at, ownCreatorPrefixes: ownCreatorPrefixes() }), at };
}

function refresh(epoch: number, now: number, fallback: Result | null): Entry {
  const entry: Entry = { at: now, settled: null, fallback, promise: compute(epoch) };
  entry.promise.then(r => { entry.settled = r; }, () => {
    // Don't keep a failure: serve the previous result (if any) as stale, so the next request retries.
    if (cache.epochs.get(epoch) !== entry) return;
    if (fallback) cache.epochs.set(epoch, { at: 0, promise: Promise.resolve(fallback), settled: fallback, fallback: null });
    else cache.epochs.delete(epoch);
  });
  cache.epochs.delete(epoch);
  cache.epochs.set(epoch, entry);
  while (cache.epochs.size > ENTRIES_MAX) cache.epochs.delete(cache.epochs.keys().next().value as number);
  return entry;
}

/** One epoch's evidence, cached (see the top). null: the epoch has no counted heights. */
export async function getEpochEvidence(epoch: number): Promise<ProvidersEvidence | null> {
  const now = Date.now();
  const current = cache.epochs.get(epoch);
  // the previous result is only a fallback when it has something counted
  const previous = current?.settled?.evidence ? current.settled : current?.fallback ?? null;
  const period = current?.settled?.evidence?.complete ? FINAL_MS : SUMMARY_MS;
  const entry = !current || now - current.at > period ? refresh(epoch, now, previous) : current;
  if (entry.settled) return entry.settled.evidence;
  const old = entry.fallback;
  // a complete epoch's result is final, whatever its age; any other is served up to STALE_MAX_MS old
  return (old && (old.evidence!.complete || now - old.at <= STALE_MAX_MS) ? old : await entry.promise).evidence;
}

/**
 * The evidence for ?epoch= (callers check enableHistoricalData first: this reads the database). null: that epoch has
 * no counted heights (yet) or hasn't begun, or there is no tip to tell which epoch is the current one.
 */
export async function getEvidence(selector: EpochSelector): Promise<ProvidersEvidence | null> {
  const tip = await tipHeight();
  if (tip === null) return null;
  const current = Math.floor(tip / EPOCH_BLOCKS);
  const epoch = selector === "current" ? current : selector === "last" ? current - 1 : selector;
  // an epoch that hasn't begun has nothing to read (and no cache entry to keep)
  return epoch < 0 || epoch > current ? null : getEpochEvidence(epoch);
}

export interface GuideEvidence { last: ProvidersEvidence | null; current: ProvidersEvidence | null; current_epoch: number | null }

/**
 * The last full epoch and the current one, for the text page. null with historical data disabled (no database
 * touched); a read that fails throws.
 */
export async function loadGuideEvidence(): Promise<GuideEvidence | null> {
  if (!enableHistoricalData) return null;
  const tip = await tipHeight();
  if (tip === null) return { last: null, current: null, current_epoch: null };
  const current_epoch = Math.floor(tip / EPOCH_BLOCKS);
  const [last, current] = await Promise.all([
    current_epoch > 0 ? getEpochEvidence(current_epoch - 1) : null, getEpochEvidence(current_epoch),
  ]);
  return { last, current, current_epoch };
}
