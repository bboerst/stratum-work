/**
 * Pure data shaping and exact 0–100% threshold sweep for /v/threshold ("Where would you draw the line?").
 *
 * Given one epoch's /api/template-providers/evidence payload (plus the matching GroupColumn from
 * /api/template-providers?range=all when available for exact miner-creator and unplaced-pool splits), computes:
 *   1. All comparable pairs of (feed, pool paid) nodes with min(sets_a, sets_b) >= minSets, plus explicit counts
 *      of excluded low-set nodes and pairs so nothing is dropped silently.
 *   2. Exact piecewise-constant k50 (> 1/2) and k33 (> 1/3) modelled operator counts across the full [0, 1]
 *      threshold range (both below AND above the site's 80% line) using an incremental union-find sweep over
 *      exact distinct pair share ratios, combined with same-pool operator joining (matching templateProviders.ts
 *      and cooperate.ts).
 *   3. The exact plateau interval around 80% where k50 stays constant, capped tick marks for SVG rendering,
 *      and hover-ready summaries.
 */
import type { ProvidersEvidence } from "@/lib/providersEvidence";
import {
  coalition,
  columnFirst,
  epochColumnsOf,
  fewestAbove,
  isComplete,
} from "@/lib/cooperate";
import {
  EPOCH_BLOCKS,
  NOT_ON_FEEDS,
  SEVERAL_PROVIDERS,
  UNIDENTIFIED,
  isExcludedOperatorPayer,
  type GroupColumn,
  type TemplateGroup,
} from "@/lib/templateProviders";

export const SITE_DEFAULT_THRESHOLD_PCT = 80;
export const ALMOST_NOTHING_SHARE = 0.03;
export const ALMOST_EVERYTHING_SHARE = 0.8;
export const MAX_RENDERED_TICKS = 300;
export const TICK_SAMPLE_LIMIT = 6;

export interface EpochOption {
  epoch: number;
  firstHeight: number;
  lastHeight: number;
  blocks: number;
  complete: boolean;
  /** Bitcoin-time label (heights & epoch number only; dates appear in hovers only). */
  label: string;
  /** Column title (may contain dates; for hover tooltips only). */
  title: string;
  column: GroupColumn;
}

export interface ComparablePair {
  a: number;
  b: number;
  shared: number;
  minSets: number;
  /** Unrounded ratio shared / min(sets_a, sets_b), matching groupEpoch's exact comparison. */
  exactShare: number;
  /** Rounded down to 2 decimal percentage points (0..100), matching shareOf's bar guarantee. */
  displayPct: number;
  feedA: string;
  poolA: string | null;
  feedB: string;
  poolB: string | null;
  samePool: boolean;
  sameProvider80: boolean;
}

export interface TickGroup {
  /** Representative share in (0, 1] for x placement and threshold comparison. */
  share: number;
  minShare: number;
  maxShare: number;
  /** Exact number of comparable nonzero pairs grouped in this tick mark. */
  count: number;
  /** Up to TICK_SAMPLE_LIMIT representative pairs (largest minSets first) for hover display. */
  samplePairs: ComparablePair[];
}

export interface ThresholdStep {
  from: number;
  to: number;
  fromInclusive: boolean;
  toInclusive: boolean;
  k50: number | null;
  k33: number | null;
  top50: number;
  top33: number;
  operators: number;
}

export interface K50Segment {
  from: number;
  to: number;
  fromInclusive: boolean;
  toInclusive: boolean;
  k50: number | null;
  k33Min: number | null;
  k33Max: number | null;
  operatorsMin: number;
  operatorsMax: number;
}

export interface ThresholdPlateau {
  k50: number | null;
  from: number;
  to: number;
  fromInclusive: boolean;
  toInclusive: boolean;
  widthPct: number;
}

export interface ThresholdCoverage {
  totalBlocks: number;
  placedProducerBlocks: number;
  minerBuilt: number;
  notOnOurFeeds: number;
  unidentified: number;
  severalProviders: number;
  unplacedTotal: number;
  provenBlocks: number | null;
  siteK50Lo: number | null;
  siteK50Hi: number | null;
  siteK33Lo: number | null;
  siteK33Hi: number | null;
}

export interface ThresholdSweep {
  epoch: number;
  firstHeight: number;
  lastHeight: number;
  heightsCounted: number;
  blocks: number;
  complete: boolean;
  firstBlockMs: number | null;
  lastBlockMs: number | null;
  minSets: number;
  siteSetsMin: number;
  siteShareMin: number;
  totalNodes: number;
  comparableNodes: number;
  excludedLowSetNodes: number;
  totalComparablePairs: number;
  nonzeroComparablePairs: ComparablePair[];
  zeroComparablePairs: number;
  excludedLowSetNonzeroPairs: number;
  almostNothingCount: number;
  almostEverythingCount: number;
  tickGroups: TickGroup[];
  steps: ThresholdStep[];
  k50Steps: K50Segment[];
  at80: {
    k50: number | null;
    k33: number | null;
    operators: number;
    siteK50: number | null;
    siteK33: number | null;
    /** True/false when site k50 is known; null when neither column nor evidence carries site coalition data. */
    matchesSite: boolean | null;
  };
  /** True when GroupColumn was absent and miner-built / not-on-our-feeds blocks fell back to 1-block units. */
  usedUnitFallback: boolean;
  plateau50: ThresholdPlateau;
  coverage: ThresholdCoverage;
}

const fmtInt = (n: number) => n.toLocaleString("en-US");

/** Build selectable difficulty epochs from /api/template-providers columns, newest first (Bitcoin time labels). */
export function availableEpochs(columns: readonly GroupColumn[]): EpochOption[] {
  const out: EpochOption[] = [];
  for (const col of epochColumnsOf(columns)) {
    const firstHeight = columnFirst(col);
    if (firstHeight === null || col.tot <= 0) continue;
    const epoch = Math.floor(firstHeight / EPOCH_BLOCKS);
    const lastHeight = firstHeight + EPOCH_BLOCKS - 1;
    const complete = isComplete(col);
    const label = complete
      ? `${fmtInt(firstHeight)}–${fmtInt(lastHeight)} (epoch ${epoch})`
      : `${fmtInt(firstHeight)}–${fmtInt(lastHeight)} (epoch ${epoch} · ${fmtInt(col.tot)}/${fmtInt(EPOCH_BLOCKS)})`;
    out.push({ epoch, firstHeight, lastHeight, blocks: col.tot, complete, label, title: col.title, column: col });
  }
  return out.sort((a, b) => b.epoch - a.epoch);
}

/** Prefer finished epochs for the selector, falling back to any counted epoch when none is complete yet. */
export function selectableEpochs(options: readonly EpochOption[]): EpochOption[] {
  const finished = options.filter((o) => o.complete);
  return finished.length > 0 ? finished : [...options];
}

/** Default epoch: latest complete epoch, or latest available if none is complete yet. */
export function defaultEpochOption(options: readonly EpochOption[]): EpochOption | null {
  return selectableEpochs(options)[0] ?? null;
}

function normPool(pool: string | null): string | null {
  if (pool === null) return null;
  const trimmed = pool.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/** Extract miner-creator and unplaced unit sizes identically to web/lib/cooperate.ts. */
function extractRestSizes(evidence: ProvidersEvidence, column: GroupColumn | null): number[] {
  if (column) {
    const sizes: number[] = [];
    for (const g of column.groups) {
      if (g.kind === "miner") {
        const listed = g.creators.map(([, n]) => n);
        const rest = g.n - listed.reduce((s, n) => s + n, 0);
        for (const n of listed) sizes.push(n);
        for (let i = 0; i < rest; i++) sizes.push(1);
      } else if (g.kind === "other") {
        if (g.name === UNIDENTIFIED || g.name === SEVERAL_PROVIDERS) {
          for (let i = 0; i < g.n; i++) sizes.push(1);
        } else {
          const listed = g.name === NOT_ON_FEEDS ? g.via.map(([, n]) => n) : [g.n];
          const rest = g.n - listed.reduce((s, n) => s + n, 0);
          for (const n of listed) sizes.push(n);
          for (let i = 0; i < rest; i++) sizes.push(1);
        }
      }
    }
    return sizes;
  }
  // Fallback when column isn't available: treat each non-producer block as its own 1-block unit.
  const other = evidence.other_blocks;
  const count =
    other.miner_built +
    other.not_on_our_feeds +
    other.unidentified +
    (other.several_providers ?? 0);
  return Array.from({ length: Math.max(0, count) }, () => 1);
}

interface BlockBucket {
  /** Anchor node index whose operator component receives these blocks. */
  nodeIndex: number;
  blocks: number;
}

/**
 * Map every producer provider's blocks (from evidence.providers[].block_pools) to an anchor node index in
 * evidence.nodes:
 * - For each { pool, blocks } in p.block_pools: if p.nodes contains a node paying `pool`, anchor to the
 *   largest-sets such node (all nodes paying an identified non-excluded pool are in the same operator unit at
 *   every threshold by same-pool operator joining).
 * - Otherwise (e.g. a cross-pool exact-match block whose pool had no node in p), anchor to p's largest-sets node.
 * At t <= 0.80 (when all nodes of p remain in one component), every anchor in p resolves to the exact same unit.
 */
function buildBlockBuckets(evidence: ProvidersEvidence): BlockBucket[] {
  const nodes = evidence.nodes;
  const better = (a: number, b: number) =>
    nodes[a].sets > nodes[b].sets ||
    (nodes[a].sets === nodes[b].sets &&
      (nodes[a].templates > nodes[b].templates || (nodes[a].templates === nodes[b].templates && a < b)));

  const buckets: BlockBucket[] = [];
  for (const prov of evidence.providers) {
    if (prov.blocks <= 0 || prov.nodes.length === 0) continue;
    let bestOverall = prov.nodes[0];
    const bestByPool = new Map<string, number>();
    let bestUnidentified: number | null = null;
    for (const ni of prov.nodes) {
      if (better(ni, bestOverall)) bestOverall = ni;
      const np = normPool(nodes[ni].pool);
      if (np === null) {
        if (bestUnidentified === null || better(ni, bestUnidentified)) bestUnidentified = ni;
      } else {
        const cur = bestByPool.get(np);
        if (cur === undefined || better(ni, cur)) bestByPool.set(np, ni);
      }
    }

    if (prov.block_pools.length === 0) {
      buckets.push({ nodeIndex: bestOverall, blocks: prov.blocks });
      continue;
    }

    let accounted = 0;
    for (const bp of prov.block_pools) {
      if (bp.blocks <= 0) continue;
      accounted += bp.blocks;
      const np = normPool(bp.pool);
      let anchor = bestOverall;
      if (np === null || np === UNIDENTIFIED) {
        anchor = bestUnidentified ?? bestOverall;
      } else {
        anchor = bestByPool.get(np) ?? bestOverall;
      }
      buckets.push({ nodeIndex: anchor, blocks: bp.blocks });
    }
    const remainder = prov.blocks - accounted;
    if (remainder > 0) {
      buckets.push({ nodeIndex: bestOverall, blocks: remainder });
    }
  }
  return buckets;
}

/** Group nonzero comparable pairs into at most MAX_RENDERED_TICKS marks while preserving exact pair counts. */
export function buildTickGroups(pairs: readonly ComparablePair[], maxMarks = MAX_RENDERED_TICKS): TickGroup[] {
  if (pairs.length === 0) return [];

  const binWith = (resolution: number): TickGroup[] => {
    const map = new Map<number, ComparablePair[]>();
    for (const p of pairs) {
      const key = Math.round(p.exactShare * resolution);
      const list = map.get(key);
      if (list) list.push(p);
      else map.set(key, [p]);
    }
    const out: TickGroup[] = [];
    for (const list of map.values()) {
      list.sort((x, y) => y.minSets - x.minSets || y.exactShare - x.exactShare || x.a - y.a || x.b - y.b);
      let minShare = list[0].exactShare;
      let maxShare = list[0].exactShare;
      for (const p of list) {
        if (p.exactShare < minShare) minShare = p.exactShare;
        if (p.exactShare > maxShare) maxShare = p.exactShare;
      }
      // Place binned mark at its true midpoint (exact share when all pairs in the bin share one value)
      out.push({
        share: (minShare + maxShare) / 2,
        minShare,
        maxShare,
        count: list.length,
        samplePairs: list.slice(0, TICK_SAMPLE_LIMIT),
      });
    }
    return out.sort((a, b) => a.share - b.share);
  };

  for (const res of [2000, 1000, 500, 200, 100]) {
    const grouped = binWith(res);
    if (grouped.length <= maxMarks || res === 100) return grouped;
  }
  return binWith(100);
}

/**
 * Split any binned tick that straddles the active threshold ratio `t` into separate `< t` and `>= t`
 * marks so a mixed bin never colours pairs on the wrong side of the line. Fast-path returns `tickGroups`
 * unchanged when no bin straddles `t`.
 */
export function ticksForThreshold(
  pairs: readonly ComparablePair[],
  tickGroups: readonly TickGroup[],
  thresholdRatio: number,
): readonly TickGroup[] {
  const hasStraddle = tickGroups.some((tg) => tg.minShare < thresholdRatio && tg.maxShare >= thresholdRatio);
  if (!hasStraddle) return tickGroups;

  const makeGroup = (list: ComparablePair[]): TickGroup => {
    list.sort((x, y) => y.minSets - x.minSets || y.exactShare - x.exactShare || x.a - y.a || x.b - y.b);
    let minShare = list[0].exactShare;
    let maxShare = list[0].exactShare;
    for (const p of list) {
      if (p.exactShare < minShare) minShare = p.exactShare;
      if (p.exactShare > maxShare) maxShare = p.exactShare;
    }
    return {
      share: (minShare + maxShare) / 2,
      minShare,
      maxShare,
      count: list.length,
      samplePairs: list.slice(0, TICK_SAMPLE_LIMIT),
    };
  };

  const out: TickGroup[] = [];
  for (const tg of tickGroups) {
    if (!(tg.minShare < thresholdRatio && tg.maxShare >= thresholdRatio)) {
      out.push(tg);
      continue;
    }
    const below: ComparablePair[] = [];
    const above: ComparablePair[] = [];
    for (const p of pairs) {
      if (p.exactShare < tg.minShare || p.exactShare > tg.maxShare) continue;
      if (p.exactShare < thresholdRatio) below.push(p);
      else above.push(p);
    }
    if (below.length > 0) out.push(makeGroup(below));
    if (above.length > 0) out.push(makeGroup(above));
  }
  return out;
}

/**
 * Compute the full 0–100% threshold sweep for one epoch's evidence.
 * Pure, deterministic, and exact across the continuous [0, 1] threshold interval.
 */
export function computeThresholdSweep(
  evidence: ProvidersEvidence,
  column: GroupColumn | null,
  minSets: number,
): ThresholdSweep {
  const nodes = evidence.nodes;
  const nNodes = nodes.length;
  const effectiveMinSets = Math.max(1, Math.floor(minSets));

  const comparableIndices: number[] = [];
  for (let i = 0; i < nNodes; i++) {
    if (nodes[i].sets >= effectiveMinSets) comparableIndices.push(i);
  }
  const comparableNodes = comparableIndices.length;
  const excludedLowSetNodes = nNodes - comparableNodes;
  const totalComparablePairs = comparableNodes > 1 ? (comparableNodes * (comparableNodes - 1)) / 2 : 0;

  const nonzeroComparablePairs: ComparablePair[] = [];
  let excludedLowSetNonzeroPairs = 0;

  for (const [a, b, shared] of evidence.pairs) {
    if (a < 0 || b < 0 || a >= nNodes || b >= nNodes || a === b || shared <= 0) continue;
    const na = nodes[a];
    const nb = nodes[b];
    const small = Math.min(na.sets, nb.sets);
    if (small < effectiveMinSets) {
      excludedLowSetNonzeroPairs++;
      continue;
    }
    const exactShare = Math.min(1, shared / small);
    const displayPct = Math.floor(exactShare * 10_000) / 100;
    const pa = normPool(na.pool);
    const pb = normPool(nb.pool);
    nonzeroComparablePairs.push({
      a,
      b,
      shared,
      minSets: small,
      exactShare,
      displayPct,
      feedA: na.feed,
      poolA: na.pool,
      feedB: nb.feed,
      poolB: nb.pool,
      samePool: pa !== null && pa === pb && !isExcludedOperatorPayer(na.pool!),
      sameProvider80: na.provider === nb.provider,
    });
  }

  nonzeroComparablePairs.sort(
    (x, y) => y.exactShare - x.exactShare || y.minSets - x.minSets || x.a - y.a || x.b - y.b,
  );

  const zeroComparablePairs = Math.max(0, totalComparablePairs - nonzeroComparablePairs.length);
  let almostNothingNonzero = 0;
  let almostEverythingCount = 0;
  for (const p of nonzeroComparablePairs) {
    if (p.exactShare < ALMOST_NOTHING_SHARE) almostNothingNonzero++;
    if (p.exactShare >= ALMOST_EVERYTHING_SHARE) almostEverythingCount++;
  }
  const almostNothingCount = zeroComparablePairs + almostNothingNonzero;

  const tickGroups = buildTickGroups(nonzeroComparablePairs);

  // --- Incremental exact union-find sweep from t = 1 down to t = 0 ---
  const parent = Array.from({ length: nNodes }, (_, i) => i);
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let y = x;
    while (parent[y] !== r) {
      const nx = parent[y];
      parent[y] = r;
      y = nx;
    }
    return r;
  };
  const unite = (a: number, b: number): boolean => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return false;
    if (ra < rb) parent[rb] = ra;
    else parent[ra] = rb;
    return true;
  };

  // Base operator joining: nodes paying the same identified non-excluded pool are always one operator unit
  const firstByPool = new Map<string, number>();
  for (let i = 0; i < nNodes; i++) {
    const pool = nodes[i].pool;
    if (pool === null || isExcludedOperatorPayer(pool)) continue;
    const key = normPool(pool);
    if (!key) continue;
    const first = firstByPool.get(key);
    if (first === undefined) firstByPool.set(key, i);
    else unite(first, i);
  }

  const buckets = buildBlockBuckets(evidence);
  const restSizes = extractRestSizes(evidence, column);
  const tot = column ? column.tot : evidence.blocks;

  const evalState = () => {
    const byOp = new Map<number, number>();
    for (const bk of buckets) {
      const root = find(bk.nodeIndex);
      byOp.set(root, (byOp.get(root) ?? 0) + bk.blocks);
    }
    const opSizes = [...byOp.values()];
    const allSizes = [...opSizes, ...restSizes];
    const r50 = fewestAbove(allSizes, tot, 1, 2);
    const r33 = fewestAbove(allSizes, tot, 1, 3);
    return {
      k50: r50?.k ?? null,
      k33: r33?.k ?? null,
      top50: r50?.top ?? 0,
      top33: r33?.top ?? 0,
      operators: opSizes.length,
    };
  };

  // Group nonzero comparable pairs by exact ratio descending
  const ratioGroups: { ratio: number; pairs: ComparablePair[] }[] = [];
  for (const p of nonzeroComparablePairs) {
    const last = ratioGroups[ratioGroups.length - 1];
    if (last && last.ratio === p.exactShare) last.pairs.push(p);
    else ratioGroups.push({ ratio: p.exactShare, pairs: [p] });
  }

  // At t = 1.0, pairs with exactShare >= 1.0 are already active
  let groupIdx = 0;
  while (groupIdx < ratioGroups.length && ratioGroups[groupIdx].ratio >= 1) {
    for (const p of ratioGroups[groupIdx].pairs) unite(p.a, p.b);
    groupIdx++;
  }

  let cur = evalState();
  let openTo = 1;
  const descSteps: ThresholdStep[] = [];

  for (; groupIdx < ratioGroups.length; groupIdx++) {
    const { ratio, pairs } = ratioGroups[groupIdx];
    let merged = false;
    for (const p of pairs) {
      if (unite(p.a, p.b)) merged = true;
    }
    if (!merged) continue;
    const next = evalState();
    if (next.k50 !== cur.k50 || next.k33 !== cur.k33 || next.operators !== cur.operators) {
      descSteps.push({
        from: ratio,
        to: openTo,
        fromInclusive: false,
        toInclusive: true,
        ...cur,
      });
      openTo = ratio;
      cur = next;
    }
  }

  // At t = 0 exactly, every comparable pair satisfies share >= 0 (including 0-share pairs)
  let zeroMerged = false;
  for (let i = 1; i < comparableIndices.length; i++) {
    if (unite(comparableIndices[0], comparableIndices[i])) zeroMerged = true;
  }
  const zeroState = zeroMerged ? evalState() : cur;
  if (
    zeroMerged &&
    (zeroState.k50 !== cur.k50 || zeroState.k33 !== cur.k33 || zeroState.operators !== cur.operators)
  ) {
    descSteps.push({
      from: 0,
      to: openTo,
      fromInclusive: false,
      toInclusive: true,
      ...cur,
    });
    descSteps.push({
      from: 0,
      to: 0,
      fromInclusive: true,
      toInclusive: true,
      ...zeroState,
    });
  } else {
    descSteps.push({
      from: 0,
      to: openTo,
      fromInclusive: true,
      toInclusive: true,
      ...cur,
    });
  }

  // Reverse so steps are ascending from 0 to 1
  const steps = descSteps.reverse();

  // Merge adjacent steps with equal k50 for the bottom step bar and plateau calculation
  const k50Steps: K50Segment[] = [];
  for (const st of steps) {
    const prev = k50Steps[k50Steps.length - 1];
    if (prev && prev.k50 === st.k50) {
      prev.to = st.to;
      prev.toInclusive = st.toInclusive;
      if (st.k33 !== null) {
        prev.k33Min = prev.k33Min === null ? st.k33 : Math.min(prev.k33Min, st.k33);
        prev.k33Max = prev.k33Max === null ? st.k33 : Math.max(prev.k33Max, st.k33);
      }
      prev.operatorsMin = Math.min(prev.operatorsMin, st.operators);
      prev.operatorsMax = Math.max(prev.operatorsMax, st.operators);
    } else {
      k50Steps.push({
        from: st.from,
        to: st.to,
        fromInclusive: st.fromInclusive,
        toInclusive: st.toInclusive,
        k50: st.k50,
        k33Min: st.k33,
        k33Max: st.k33,
        operatorsMin: st.operators,
        operatorsMax: st.operators,
      });
    }
  }

  const siteShare = evidence.share_min || 0.8;
  const st80 = stepAtThreshold(steps, siteShare);
  const seg80 = segmentAtThreshold(k50Steps, siteShare);

  const colCoalition = column ? coalition(column) : null;
  const siteK50 = colCoalition?.k50.k ?? evidence.coalition?.k50.k ?? null;
  const siteK33 = colCoalition?.k33.k ?? evidence.coalition?.k33.k ?? null;
  const siteK50Lo = colCoalition?.k50.lo ?? evidence.coalition?.k50.lo ?? null;
  const siteK50Hi = colCoalition?.k50.hi ?? evidence.coalition?.k50.hi ?? null;
  const siteK33Lo = colCoalition?.k33.lo ?? evidence.coalition?.k33.lo ?? null;
  const siteK33Hi = colCoalition?.k33.hi ?? evidence.coalition?.k33.hi ?? null;

  const plateau50: ThresholdPlateau = seg80
    ? {
        k50: seg80.k50,
        from: seg80.from,
        to: seg80.to,
        fromInclusive: seg80.fromInclusive,
        toInclusive: seg80.toInclusive,
        widthPct: Math.max(0, (seg80.to - seg80.from) * 100),
      }
    : { k50: null, from: 0, to: 1, fromInclusive: true, toInclusive: true, widthPct: 100 };

  const placedProducerBlocks = evidence.providers.reduce((s, p) => s + p.blocks, 0);
  const other = evidence.other_blocks;
  const severalProviders = other.several_providers ?? 0;
  const unplacedTotal = other.not_on_our_feeds + other.unidentified + severalProviders;
  const provenBlocks = colCoalition?.proven ?? evidence.coalition?.proven ?? null;

  return {
    epoch: evidence.epoch,
    firstHeight: evidence.first_height,
    lastHeight: evidence.last_height,
    heightsCounted: evidence.heights_counted,
    blocks: tot,
    complete: evidence.complete,
    firstBlockMs: evidence.first_block_ms,
    lastBlockMs: evidence.last_block_ms,
    minSets: effectiveMinSets,
    siteSetsMin: evidence.sets_min,
    siteShareMin: siteShare,
    totalNodes: nNodes,
    comparableNodes,
    excludedLowSetNodes,
    totalComparablePairs,
    nonzeroComparablePairs,
    zeroComparablePairs,
    excludedLowSetNonzeroPairs,
    almostNothingCount,
    almostEverythingCount,
    tickGroups,
    steps,
    k50Steps,
    at80: {
      k50: st80?.k50 ?? null,
      k33: st80?.k33 ?? null,
      operators: st80?.operators ?? 0,
      siteK50,
      siteK33,
      matchesSite: siteK50 === null || st80?.k50 === null || st80?.k50 === undefined ? null : st80.k50 === siteK50,
    },
    usedUnitFallback: column === null && (other.miner_built > 0 || other.not_on_our_feeds > 0),
    plateau50,
    coverage: {
      totalBlocks: tot,
      placedProducerBlocks,
      minerBuilt: other.miner_built,
      notOnOurFeeds: other.not_on_our_feeds,
      unidentified: other.unidentified,
      severalProviders,
      unplacedTotal,
      provenBlocks,
      siteK50Lo,
      siteK50Hi,
      siteK33Lo,
      siteK33Hi,
    },
  };
}

function inInterval(
  seg: { from: number; to: number; fromInclusive: boolean; toInclusive: boolean },
  t: number,
): boolean {
  const above = seg.fromInclusive ? t >= seg.from : t > seg.from;
  const below = seg.toInclusive ? t <= seg.to : t < seg.to;
  return above && below;
}

/** Exact step lookup for any threshold ratio t in [0, 1]. */
export function stepAtThreshold(steps: readonly ThresholdStep[], t: number): ThresholdStep | null {
  const clamped = Math.max(0, Math.min(1, t));
  for (const st of steps) {
    if (inInterval(st, clamped)) return st;
  }
  return steps[steps.length - 1] ?? null;
}

/** Exact k50 segment lookup for any threshold ratio t in [0, 1]. */
export function segmentAtThreshold(segments: readonly K50Segment[], t: number): K50Segment | null {
  const clamped = Math.max(0, Math.min(1, t));
  for (const seg of segments) {
    if (inInterval(seg, clamped)) return seg;
  }
  return segments[segments.length - 1] ?? null;
}

/** Exact number of comparable pairs at or above threshold ratio t in [0, 1]. */
export function pairsAtOrAbove(sweep: ThresholdSweep, t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  if (clamped <= 0) return sweep.totalComparablePairs;
  // nonzeroComparablePairs is sorted descending by exactShare: binary search for count >= clamped
  const arr = sweep.nonzeroComparablePairs;
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].exactShare >= clamped) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Format a share ratio in [0, 1] as a readable percentage without hiding tiny nonzero boundaries as "0%". */
export function formatSharePct(ratio: number): string {
  const pct = Math.max(0, Math.min(100, ratio * 100));
  if (pct === 0) return "0%";
  if (pct === 100) return "100%";
  if (pct < 0.05) return "<0.1%";
  const rounded1 = Math.round(pct * 10) / 10;
  if (Math.abs(rounded1 - Math.round(rounded1)) < 1e-9 && Math.abs(pct - rounded1) < 0.05) {
    return `${Math.round(rounded1)}%`;
  }
  return `${rounded1.toFixed(1)}%`;
}

/** Format an exact pair share (2 decimal places, rounded down to match shareOf). */
export function formatPairPct(displayPct: number): string {
  if (displayPct <= 0) return "0%";
  if (displayPct >= 100) return "100%";
  return `${displayPct.toFixed(2)}%`;
}

/** Format a threshold interval (e.g. "20.4%–100%" or ">0.6%–20.4%"). */
export function formatThresholdRange(seg: {
  from: number;
  to: number;
  fromInclusive: boolean;
  toInclusive: boolean;
}): string {
  if (seg.from === seg.to) return formatSharePct(seg.from);
  const lo = formatSharePct(seg.from);
  const hi = formatSharePct(seg.to);
  const prefix = !seg.fromInclusive ? ">" : "";
  return `${prefix}${lo}–${hi}`;
}

/** Format a node label as "Feed (Pool)" or "Feed (unidentified)" (or just "Feed" if feed and pool match). */
export function formatNodeLabel(feed: string, pool: string | null): string {
  if (pool === null) return `${feed} (unidentified)`;
  if (feed.trim().toLowerCase() === pool.trim().toLowerCase()) return feed;
  return `${feed} → ${pool}`;
}

/** Format UTC date range for hover tooltips only (Bitcoin time on axes and labels). */
export function formatUtcDateRange(firstMs: number | null, lastMs: number | null): string | null {
  if (firstMs === null && lastMs === null) return null;
  const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  if (firstMs !== null && lastMs !== null) {
    const a = fmt(firstMs);
    const b = fmt(lastMs);
    return a === b ? `${a} UTC` : `${a} to ${b} UTC`;
  }
  return `${fmt((firstMs ?? lastMs)!)} UTC`;
}

/** Find the closest tick (or 0% zero-tick) within maxDistPx of cursor pixel x; returns null if none is near. */
export function nearestTickAtX(
  tickGroups: readonly TickGroup[],
  zeroComparablePairs: number,
  cursorX: number,
  xOf: (share: number) => number,
  maxDistPx = 12,
): { kind: "zero" } | { kind: "tick"; index: number; tick: TickGroup } | null {
  let bestDist = maxDistPx;
  let best: { kind: "zero" } | { kind: "tick"; index: number; tick: TickGroup } | null = null;

  if (zeroComparablePairs > 0) {
    const d0 = Math.abs(xOf(0) - cursorX);
    if (d0 <= bestDist) {
      bestDist = d0;
      best = { kind: "zero" };
    }
  }
  for (let i = 0; i < tickGroups.length; i++) {
    const d = Math.abs(xOf(tickGroups[i].share) - cursorX);
    if (d <= bestDist) {
      bestDist = d;
      best = { kind: "tick", index: i, tick: tickGroups[i] };
    }
  }
  return best;
}

export type { TemplateGroup };
