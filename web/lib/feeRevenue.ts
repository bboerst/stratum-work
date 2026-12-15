/**
 * Fee revenue per template provider (the /v/fee-revenue visual, /api/fee-revenue; docs/methodology.md, "Fee
 * revenue"). Pure, unit-tested in lib/__tests__/feeRevenue.test.ts.
 *
 * The question: when a block was found, how much would each template provider's current work have paid, compared with
 * the other providers'? The backend stores, per height and node (feed, pool paid), the coinbase output total of the
 * node's last template received (on a timeable source) before the active chain's block at that height arrived
 * (template_set_feeds.value_at_block). Here, per block:
 *   provider   the node's template provider in the block's epoch (lib/templateProviders.ts: groupEpoch), so a builder
 *              behind several feeds counts once. Only groups that are some feed's provider (feedOf) are listed; a
 *              node outside them is counted in `ungrouped`.
 *   value      the provider's latest template before the block, over its nodes (ties: the higher value).
 *   reference  the median of the providers' values at that block; a block with fewer than MIN_PROVIDERS providers is
 *              skipped (counted in `heights_skipped`).
 *   delta      value - reference (sats), and as a share of the reference's fees (reference - subsidy): blocks with
 *              more fees count the same as quiet ones. Positive: that provider's work paid more than the median's.
 * A provider is named by the pool its nodes paid in most sets in the epoch; the same name across epochs is one row.
 * The coinbase shows in-band fees only: payment outside the block (an accelerator, a side deal) isn't in it.
 */
import { EPOCH_BLOCKS, groupEpochs, nodeKey, poolNameOf, type EpochGroups, type NodeRow, type PairRow } from "./templateProviders";

export const MIN_PROVIDERS = 5;
/** Windows the visual offers; blocks per provider are listed (dots) only up to POINTS_MAX. */
export const WINDOWS = [144, 2016] as const;
export const POINTS_MAX = 144;

export interface ValueRow { height: number; feed: string; pool_id: number | null; value: number; received_ms: number }
export interface ArrivalRow { height: number; seen_ms: number }
export interface FeeRevenueInputs {
  from_height: number;
  to_height: number;
  blocks: ArrivalRow[];                    // the window's best-chain blocks that have an arrival time
  values: ValueRow[];                      // template_set_feeds rows with a value, excluded names dropped
  nodes: NodeRow[];                        // the window's epochs, for grouping
  pairs: PairRow[];
  counted: { epoch: number; heights: number }[];
  poolNames: ReadonlyMap<number, string>;
}

export interface FeePoint {
  height: number;
  delta_sats: number;
  /** delta / the reference's fees, in percent (null when the reference has no fees). */
  delta_pct: number | null;
  /** How long before the block's arrival the provider's template was received (ms). */
  age_ms: number;
}
export interface ProviderFees {
  name: string;
  feeds: string[];
  pools: string[];
  /** Blocks this provider had a value at. */
  n: number;
  median_pct: number | null;
  p10_pct: number | null;
  p90_pct: number | null;
  median_sats: number;
  /** Per block, height ascending; only for windows up to POINTS_MAX blocks. */
  points?: FeePoint[];
}
export interface FeeRevenue {
  from_height: number;
  to_height: number;
  /** Blocks in the window, those compared, and those skipped (no arrival time, or under MIN_PROVIDERS providers). */
  blocks: number;
  heights_compared: number;
  heights_skipped: number;
  /** Median over compared blocks of the reference's fees (sats). */
  median_fees_sats: number | null;
  /** Node values not in any listed provider (their node is no feed's provider in that epoch). */
  ungrouped: number;
  providers: ProviderFees[];
}

export const subsidy = (height: number): number => {
  const halvings = Math.floor(height / 210_000);
  return halvings >= 64 ? 0 : Math.floor(5_000_000_000 / 2 ** halvings);
};

function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const i = (sorted.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}
const median = (xs: readonly number[]) => quantile([...xs].sort((a, b) => a - b), 0.5);

/** Each group's name in one epoch: the pool its nodes paid in most sets (ties: the name), else its first feed. */
function groupNames(groups: EpochGroups, nodes: readonly NodeRow[], poolNames: ReadonlyMap<number, string>): string[] {
  const sets = groups.groups.map(() => new Map<string, number>());
  for (const n of nodes) {
    const gi = groups.groupOf.get(nodeKey(n.feed, n.pool_id));
    if (gi === undefined || n.pool_id === null) continue;
    const name = poolNameOf(n.pool_id, poolNames);
    sets[gi].set(name, (sets[gi].get(name) ?? 0) + n.sets);
  }
  const names = groups.groups.map((g, i) => {
    const best = [...sets[i]].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
    return best ? best[0] : g.feeds[0] ?? g.members[0].split("\u0000")[0];
  });
  // two groups of one epoch with one name: number the later ones, so neither is merged with the other
  const seen = new Map<string, number>();
  return names.map(n => { const k = (seen.get(n) ?? 0) + 1; seen.set(n, k); return k === 1 ? n : `${n} (${k})`; });
}

export function deriveFeeRevenue(input: FeeRevenueInputs, withPoints = input.to_height - input.from_height + 1 <= POINTS_MAX): FeeRevenue {
  const counted = input.counted.filter(c => c.heights > 0).sort((a, b) => a.epoch - b.epoch);
  const grouping = groupEpochs(input.nodes, input.pairs, counted);
  const lastCounted = counted.length ? counted[counted.length - 1].epoch : null;
  const names = new Map<number, string[]>();
  for (const [e, g] of grouping) names.set(e, groupNames(g, input.nodes.filter(n => n.epoch === e), input.poolNames));
  const epochOf = (h: number) => {
    const e = Math.floor(h / EPOCH_BLOCKS);
    return grouping.has(e) ? e : lastCounted !== null && e > lastCounted ? lastCounted : null;
  };

  const seen = new Map(input.blocks.map(b => [b.height, b.seen_ms]));
  const byHeight = new Map<number, ValueRow[]>();
  for (const v of input.values) {
    if (!seen.has(v.height)) continue;
    if (!byHeight.has(v.height)) byHeight.set(v.height, []);
    byHeight.get(v.height)!.push(v);
  }

  interface Acc { feeds: Set<string>; pools: Set<string>; points: FeePoint[] }
  const acc = new Map<string, Acc>();
  let compared = 0, ungrouped = 0;
  const fees: number[] = [];
  for (const h of [...byHeight.keys()].sort((a, b) => a - b)) {
    const e = epochOf(h);
    const g = e === null ? undefined : grouping.get(e);
    if (!g) continue;
    const best = new Map<number, ValueRow>();
    for (const v of byHeight.get(h)!) {
      const gi = g.groupOf.get(nodeKey(v.feed, v.pool_id));
      if (gi === undefined || g.groups[gi].feeds.length === 0) { ungrouped++; continue; }
      const b = best.get(gi);
      if (!b || v.received_ms > b.received_ms || (v.received_ms === b.received_ms && v.value > b.value)) best.set(gi, v);
    }
    if (best.size < MIN_PROVIDERS) continue;
    compared++;
    const ref = median([...best.values()].map(v => v.value))!;
    const refFees = ref - subsidy(h);
    fees.push(refFees);
    for (const [gi, v] of best) {
      const name = names.get(e!)![gi];
      const a = acc.get(name) ?? { feeds: new Set<string>(), pools: new Set<string>(), points: [] };
      g.groups[gi].feeds.forEach(f => a.feeds.add(f));
      g.groups[gi].payers.forEach(p => a.pools.add(poolNameOf(p, input.poolNames)));
      a.points.push({
        height: h, delta_sats: Math.round(v.value - ref),
        delta_pct: refFees > 0 ? ((v.value - ref) / refFees) * 100 : null,
        age_ms: seen.get(h)! - v.received_ms,
      });
      acc.set(name, a);
    }
  }

  const providers: ProviderFees[] = [...acc].map(([name, a]) => {
    const pct = a.points.map(p => p.delta_pct).filter((x): x is number => x !== null).sort((x, y) => x - y);
    return {
      name, feeds: [...a.feeds].sort(), pools: [...a.pools].sort(), n: a.points.length,
      median_pct: quantile(pct, 0.5), p10_pct: quantile(pct, 0.1), p90_pct: quantile(pct, 0.9),
      median_sats: Math.round(median(a.points.map(p => p.delta_sats)) ?? 0),
      ...(withPoints ? { points: a.points } : {}),
    };
  }).sort((x, y) => (y.median_pct ?? -Infinity) - (x.median_pct ?? -Infinity) || (x.name < y.name ? -1 : 1));

  const inWindow = input.to_height - input.from_height + 1;
  return {
    from_height: input.from_height, to_height: input.to_height, blocks: inWindow,
    heights_compared: compared, heights_skipped: inWindow - compared,
    median_fees_sats: median(fees), ungrouped, providers,
  };
}
