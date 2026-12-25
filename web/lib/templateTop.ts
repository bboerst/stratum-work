/**
 * Per-pool template-top fee rates at positions 1–15 vs our node's mempool (#334).
 *
 * Pure data model and aggregation (zero DB or React imports): the Postgres reads live in lib/db/template-top.ts and
 * the route in app/api/template-top/route.ts. The measurement, hash-verification contract, and limits are documented
 * in docs/methodology.md ("Template positions 1-15").
 *
 * Key honesty invariants:
 * - Every stored position in `template_decodes` is hash-verified (pos 1 is branch 0 itself; pos 2-3, 4-7, 8-15 are
 *   stored only when mempool candidates reproduce branch 1, 2, or 3 exactly).
 * - An undecoded level (`verified_to < p`) means ONLY that our mempool candidates did not reproduce that merkle
 *   branch — never anything about the pool. Coverage (`verified / sets`) is always tracked per feed and position.
 * - Transactions at position 1 not found in `mempool_txs` within our 15-day lookback are counted explicitly
 *   (`pos1_not_in_mempool`) rather than dropped silently; verified positions without a recorded fee/vsize are counted
 *   in `missing_fee` so `measured + missing_fee === verified`.
 * - Positions 1–15 describe only the top of each template, never the minimum fee rate for next-block inclusion.
 * - Reference timestamps come strictly from timeable (non-VPN) sources with `blocks_best` fallback, never VPN-only
 *   receive times.
 */

export const TEMPLATE_TOP_POSITIONS = [1, 3, 7, 15] as const;
export type TemplateTopPosition = (typeof TEMPLATE_TOP_POSITIONS)[number];

/** Ranges in Bitcoin time: 36 blocks (~6 h), 144 blocks (~1 day, default), 504 blocks (~3.5 days). */
export const TEMPLATE_TOP_RANGES = [36, 144, 504] as const;
export type TemplateTopRange = (typeof TEMPLATE_TOP_RANGES)[number];
export const DEFAULT_TEMPLATE_TOP_RANGE: TemplateTopRange = 144;

/** Modelled comparison thresholds against our node's fee-ordered mempool reference at the same height & position. */
export const BELOW_REF_RATIO = 0.9;
export const ABOVE_REF_RATIO = 1.1;
export const DIP_RATIO = 0.5;

/** One row from `template_decode_heights` (including `decoded_at_ms` for re-decode cache invalidation). */
export interface DecodedHeightEntry {
  height: number;
  decoded_at_ms: number;
}

/** One distinct decoded non-empty transaction set received by a feed at a closed height. */
export interface FeedDecodeRow {
  height: number;
  feed: string;
  verified_to: 1 | 3 | 7 | 15;
  /** Earliest receive time from a timeable (non-VPN) source (`timing_source(s.kind)`), or null if VPN-only. */
  timeable_received_ms: number | null;
  /** Internal-order lowercase hex txids at positions 1, 3, 7, 15 (null when verified_to < position). */
  tx1: string;
  tx3: string | null;
  tx7: string | null;
  tx15: string | null;
}

/** Fee-rate lookup result for a txid in `mempool_txs` (internal-order lowercase hex). */
export interface TxFeeLookup {
  /** True when at least one `mempool_txs` row existed in the 15-day lookback window. */
  found: boolean;
  /** Own fee rate `fee / vsize` in sat/vB (null when not found, fee is null, or vsize <= 0). */
  rate: number | null;
}

/** One candidate row from `mempool_txs` alive during a height chunk, used for the node mempool reference. */
export interface MempoolTopRow {
  txid: string;
  first_seen_ms: number;
  /** Exact microsecond `first_seen::text` key from Postgres when available (falls back to `first_seen_ms`). */
  first_seen_key?: string;
  removed_at_ms: number | null;
  /** Own fee rate `fee / vsize` in sat/vB (what we display and compare). */
  rate: number;
  /** Ancestor score `ancestor_fees / ancestor_size` else `fee / vsize` (ordering, matching Bitcoin Core). */
  score: number;
  /** Unconfirmed ancestor count as of first seen (when > 1, its unconfirmed parents are inserted first). */
  ancestor_count: number | null;
  /** Internal-order hex block hash that mined or conflicted with this tx, if any. */
  block_hash: string | null;
}

/** One unconfirmed parent link from `mempool_tx_inputs` joined to the parent's `mempool_txs` row. */
export interface MempoolParentLink {
  child_txid: string;
  child_first_seen_ms: number;
  child_first_seen_key?: string;
  parent_txid: string;
  parent_first_seen_ms: number;
  parent_first_seen_key?: string;
  parent_removed_at_ms: number | null;
  /** Parent's own fee rate `fee / vsize` in sat/vB (null if fee/vsize missing). */
  parent_rate: number | null;
  parent_ancestor_count: number | null;
  parent_block_hash: string | null;
}

/** Immutable per-feed summary inside one closed height. */
export interface HeightFeedTop {
  feed: string;
  sets: number;
  pos1_not_in_mempool: number;
  verified: Record<TemplateTopPosition, number>;
  missing_fee: Record<TemplateTopPosition, number>;
  /** Measured own fee rates (sat/vB) per verified set with a known mempool fee/vsize. */
  rates: Record<TemplateTopPosition, number[]>;
}

/** Immutable per-height record cached in memory once computed for a closed decoded height. */
export interface HeightTemplateTop {
  height: number;
  /** Median timeable receive time at this height (with `blocks_best` fallback; hover date only, never VPN-only). */
  ref_time_ms: number;
  /** Node fee-ordered mempool own fee rate (sat/vB) at positions 1, 3, 7, 15 at `ref_time_ms`. */
  node_ref: Record<TemplateTopPosition, number | null>;
  feeds: HeightFeedTop[];
}

export interface FeedPositionStats {
  verified: number;
  /** verified / feed.sets (0..1) */
  coverage: number;
  measured: number;
  /** verified - measured (not in mempool or missing fee/vsize) */
  missing_fee: number;
  p25: number | null;
  p50: number | null;
  p75: number | null;
  /** Measured sets at heights where our node mempool reference was also available. */
  compared: number;
  /** Sets with fee rate < BELOW_REF_RATIO * node_ref at the same height & position. */
  below_ref: number;
  /** Sets with fee rate > ABOVE_REF_RATIO * node_ref at the same height & position. */
  above_ref: number;
  /** Sets with fee rate < DIP_RATIO * node_ref (a >50% dip below our node's mempool at that position). */
  dip_half: number;
}

export interface FeedTemplateTopSummary {
  feed: string;
  heights_seen: number;
  sets: number;
  pos1_not_in_mempool: number;
  positions: Record<TemplateTopPosition, FeedPositionStats>;
}

export interface NodeRefPositionSummary {
  heights: number;
  p25: number | null;
  p50: number | null;
  p75: number | null;
}

/** Compact per-height point for the Bitcoin-height dip series. */
export interface HeightDipPoint {
  h: number;
  /** Reference time in whole seconds since epoch (dates only in hovers; never from VPN-only sources). */
  t: number;
  /** Node mempool reference fee rates (sat/vB) at positions [1, 3, 7, 15]. */
  ref: [number | null, number | null, number | null, number | null];
  /** Count of feed-sets dipping < DIP_RATIO * node_ref at positions [1, 3, 7, 15]. */
  dips: [number, number, number, number];
  /** Count of compared feed-sets at positions [1, 3, 7, 15]. */
  compared: [number, number, number, number];
  /** Feed-sets whose position-1 txid was not found in our mempool record. */
  pos1_missing: number;
  sets: number;
}

export interface TemplateTopTotals {
  heights_in_window: number;
  heights_decoded: number;
  heights_loaded: number;
  sets: number;
  pos1_not_in_mempool: number;
  verified: Record<TemplateTopPosition, number>;
}

export interface TemplateTopAggregate {
  node_ref: Record<TemplateTopPosition, NodeRefPositionSummary>;
  feeds: FeedTemplateTopSummary[];
  heights: HeightDipPoint[];
  /** Heights inside [from_height, to_height] absent from `template_decode_heights` (explicit gaps). */
  undecoded_heights: number[];
  totals: TemplateTopTotals;
}

export interface TemplateTopResponse {
  enabled: true;
  supported: true;
  range: TemplateTopRange;
  tip_height: number | null;
  decode_min_height: number | null;
  decode_max_height: number | null;
  from_height: number | null;
  to_height: number | null;
  /** False while older chunks are still warming in the background; clients re-check shortly. */
  complete: boolean;
  below_ref_ratio: number;
  above_ref_ratio: number;
  dip_ratio: number;
  generated_at: number;
  node_ref: Record<TemplateTopPosition, NodeRefPositionSummary>;
  feeds: FeedTemplateTopSummary[];
  heights: HeightDipPoint[];
  undecoded_heights: number[];
  totals: TemplateTopTotals;
}

/** Linear-interpolated quantile over an ascending numeric array (p in [0, 1]). */
export function quantile(sorted: readonly number[], p: number): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  if (n === 1) return sorted[0];
  const idx = p * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/** Round sat/vB values to 2 decimals for compact JSON payloads while keeping sub-1 sat/vB precision. */
export function roundRate(v: number | null): number | null {
  return v === null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100;
}

function aliveAt(firstSeenMs: number, removedAtMs: number | null, refTimeMs: number): boolean {
  return firstSeenMs <= refTimeMs && (removedAtMs === null || refTimeMs < removedAtMs);
}

function sortCandidates(rows: readonly MempoolTopRow[]): MempoolTopRow[] {
  return [...rows].sort(
    (a, b) =>
      b.score - a.score ||
      (a.txid < b.txid ? -1 : a.txid > b.txid ? 1 : 0) ||
      a.first_seen_ms - b.first_seen_ms,
  );
}

/**
 * The first `count` alive, non-excluded candidate rows reachable at `refTimeMs` (ignoring ancestors, since inserting
 * unconfirmed ancestors can only fill the list sooner). Mirrors `scanned()` in `backend/resolver.py`.
 */
export function scannedTopCandidates(
  rows: readonly MempoolTopRow[],
  refTimeMs: number,
  parentBlockHashHex: string | null,
  count = 15,
): MempoolTopRow[] {
  const sorted = sortCandidates(rows);
  const out: MempoolTopRow[] = [];
  const seen = new Set<string>();
  for (const r of sorted) {
    if (!aliveAt(r.first_seen_ms, r.removed_at_ms, refTimeMs)) continue;
    if (parentBlockHashHex !== null && r.block_hash === parentBlockHashHex) continue;
    if (seen.has(r.txid)) continue;
    seen.add(r.txid);
    out.push(r);
    if (out.length >= count) break;
  }
  return out;
}

/**
 * Compute a height's reference timestamp strictly from timeable (non-VPN) template receive times, falling back to
 * the block's stored time (`blocks_best.seen_at ?? block_time`) when no timeable source exists at that height.
 * Never uses VPN-only receive times.
 */
export function medianTimeableMs(
  feedDecodes: readonly FeedDecodeRow[],
  fallbackTimeMs: number | null,
): number | null {
  const times = feedDecodes
    .map((d) => d.timeable_received_ms)
    .filter((t): t is number => t !== null && Number.isFinite(t))
    .sort((a, b) => a - b);
  if (times.length > 0) return times[Math.floor(times.length / 2)];
  return fallbackTimeMs !== null && Number.isFinite(fallbackTimeMs) ? fallbackTimeMs : null;
}

/**
 * Our node's fee-ordered mempool projection at `refTimeMs` (positions 1, 3, 7, 15).
 * Orders alive transactions by ancestor score descending (ties by txid, then first_seen), inserts each candidate's
 * alive unconfirmed ancestors deepest-first before the candidate itself (matching Bitcoin Core's block assembler and
 * `backend/resolver.py`), excludes transactions mined in or conflicting with `parentBlockHashHex` (including as
 * inserted ancestors), and returns each position's own fee rate (`fee / vsize`).
 */
export function nodeMempoolReference(
  rows: readonly MempoolTopRow[],
  parents: readonly MempoolParentLink[],
  refTimeMs: number,
  parentBlockHashHex: string | null,
): Record<TemplateTopPosition, number | null> {
  const parentsByChild = new Map<string, MempoolParentLink[]>();
  const excludedTxids = new Set<string>();
  const rateByTxid = new Map<string, number | null>();

  for (const r of rows) {
    if (parentBlockHashHex !== null && r.block_hash === parentBlockHashHex) {
      excludedTxids.add(r.txid);
    }
    if (!rateByTxid.has(r.txid)) rateByTxid.set(r.txid, r.rate);
  }
  for (const link of parents) {
    const key = `${link.child_txid}:${link.child_first_seen_key ?? link.child_first_seen_ms}`;
    const list = parentsByChild.get(key);
    if (list) list.push(link);
    else parentsByChild.set(key, [link]);
    if (parentBlockHashHex !== null && link.parent_block_hash === parentBlockHashHex) {
      excludedTxids.add(link.parent_txid);
    }
    if (link.parent_rate !== null || !rateByTxid.has(link.parent_txid)) {
      rateByTxid.set(link.parent_txid, link.parent_rate);
    }
  }

  const aliveAncestors = (txid: string, firstSeenKey: string): string[] => {
    const depth = new Map<string, number>();
    const visiting = new Set<string>();
    const walk = (kTx: string, kFs: string, d: number) => {
      const nodeKey = `${kTx}:${kFs}`;
      if (visiting.has(nodeKey)) return;
      const links = parentsByChild.get(nodeKey);
      if (!links) return;
      visiting.add(nodeKey);
      try {
        for (const l of links) {
          if (!aliveAt(l.parent_first_seen_ms, l.parent_removed_at_ms, refTimeMs)) continue;
          const pKey = `${l.parent_txid}:${l.parent_first_seen_key ?? l.parent_first_seen_ms}`;
          if (visiting.has(pKey)) continue;
          if ((depth.get(l.parent_txid) ?? -1) < d) {
            depth.set(l.parent_txid, d);
            walk(l.parent_txid, l.parent_first_seen_key ?? String(l.parent_first_seen_ms), d + 1);
          }
        }
      } finally {
        visiting.delete(nodeKey);
      }
    };
    walk(txid, firstSeenKey, 1);
    return [...depth.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([ptx]) => ptx);
  };

  const sorted = sortCandidates(rows);
  const picked: (number | null)[] = [];
  const listed = new Set<string>();

  for (const r of sorted) {
    if (!aliveAt(r.first_seen_ms, r.removed_at_ms, refTimeMs)) continue;
    if (excludedTxids.has(r.txid)) continue;
    for (const ptx of aliveAncestors(r.txid, r.first_seen_key ?? String(r.first_seen_ms))) {
      if (listed.has(ptx) || excludedTxids.has(ptx)) continue;
      listed.add(ptx);
      picked.push(rateByTxid.get(ptx) ?? null);
      if (picked.length >= 15) break;
    }
    if (picked.length >= 15) break;
    if (!listed.has(r.txid)) {
      listed.add(r.txid);
      picked.push(r.rate);
      if (picked.length >= 15) break;
    }
  }

  return {
    1: picked.length >= 1 ? roundRate(picked[0]) : null,
    3: picked.length >= 3 ? roundRate(picked[2]) : null,
    7: picked.length >= 7 ? roundRate(picked[6]) : null,
    15: picked.length >= 15 ? roundRate(picked[14]) : null,
  };
}

function txAt(row: FeedDecodeRow, pos: TemplateTopPosition): string | null {
  if (pos === 1) return row.tx1;
  if (pos === 3) return row.verified_to >= 3 ? row.tx3 : null;
  if (pos === 7) return row.verified_to >= 7 ? row.tx7 : null;
  return row.verified_to >= 15 ? row.tx15 : null;
}

/**
 * Assemble the immutable summary for one closed decoded height from its feed-decode rows, tx fee map,
 * candidate mempool top rows, unconfirmed parent links, and fallback block time.
 */
export function buildHeightTemplateTop(
  height: number,
  feedDecodes: readonly FeedDecodeRow[],
  txFees: ReadonlyMap<string, TxFeeLookup>,
  mempoolTop: readonly MempoolTopRow[],
  parents: readonly MempoolParentLink[],
  parentBlockHashHex: string | null,
  fallbackTimeMs: number | null,
): HeightTemplateTop {
  if (feedDecodes.length === 0) {
    return {
      height,
      ref_time_ms: 0,
      node_ref: { 1: null, 3: null, 7: null, 15: null },
      feeds: [],
    };
  }
  const refTimeMs = medianTimeableMs(feedDecodes, fallbackTimeMs);
  const nodeRef =
    refTimeMs !== null
      ? nodeMempoolReference(mempoolTop, parents, refTimeMs, parentBlockHashHex)
      : { 1: null, 3: null, 7: null, 15: null };

  const byFeed = new Map<string, HeightFeedTop>();
  for (const row of feedDecodes) {
    let entry = byFeed.get(row.feed);
    if (!entry) {
      entry = {
        feed: row.feed,
        sets: 0,
        pos1_not_in_mempool: 0,
        verified: { 1: 0, 3: 0, 7: 0, 15: 0 },
        missing_fee: { 1: 0, 3: 0, 7: 0, 15: 0 },
        rates: { 1: [], 3: [], 7: [], 15: [] },
      };
      byFeed.set(row.feed, entry);
    }
    entry.sets++;
    for (const pos of TEMPLATE_TOP_POSITIONS) {
      const txid = txAt(row, pos);
      if (txid === null) continue;
      entry.verified[pos]++;
      const info = txFees.get(txid);
      if (pos === 1 && (!info || !info.found)) {
        entry.pos1_not_in_mempool++;
      }
      if (info && info.rate !== null && Number.isFinite(info.rate)) {
        entry.rates[pos].push(roundRate(info.rate)!);
      } else {
        entry.missing_fee[pos]++;
      }
    }
  }

  return {
    height,
    ref_time_ms: refTimeMs ?? 0,
    node_ref: nodeRef,
    feeds: [...byFeed.values()].sort((a, b) => a.feed.localeCompare(b.feed)),
  };
}

/**
 * Group sorted missing heights into bounded contiguous chunks of at most `maxChunk` heights, newest-first so
 * recent heights load first while older chunks warm in the background.
 */
export function chunkHeights(missing: readonly number[], maxChunk = 24): [number, number][] {
  if (missing.length === 0) return [];
  const sorted = [...new Set(missing)].sort((a, b) => a - b);
  const chunks: [number, number][] = [];
  let start = sorted[0];
  let end = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const h = sorted[i];
    if (h - start + 1 <= maxChunk) {
      end = h;
    } else {
      chunks.push([start, end]);
      start = h;
      end = h;
    }
  }
  chunks.push([start, end]);
  return chunks.reverse();
}

/**
 * Aggregate cached per-height records into the API response shape for [fromHeight, toHeight].
 * Tracks every undecoded height in the window explicitly so gaps are never hidden.
 */
export function aggregateTemplateTop(
  loadedHeights: readonly HeightTemplateTop[],
  decodedHeights: readonly number[],
  fromHeight: number,
  toHeight: number,
): TemplateTopAggregate {
  const decodedSet = new Set(decodedHeights);
  const undecoded_heights: number[] = [];
  for (let h = fromHeight; h <= toHeight; h++) {
    if (!decodedSet.has(h)) undecoded_heights.push(h);
  }

  const ordered = [...loadedHeights]
    .filter((h) => h.height >= fromHeight && h.height <= toHeight)
    .sort((a, b) => a.height - b.height);

  const nodeSamples: Record<TemplateTopPosition, number[]> = { 1: [], 3: [], 7: [], 15: [] };
  const feedAccum = new Map<
    string,
    {
      feed: string;
      heights_seen: number;
      sets: number;
      pos1_not_in_mempool: number;
      verified: Record<TemplateTopPosition, number>;
      missing_fee: Record<TemplateTopPosition, number>;
      rates: Record<TemplateTopPosition, number[]>;
      compared: Record<TemplateTopPosition, number>;
      below_ref: Record<TemplateTopPosition, number>;
      above_ref: Record<TemplateTopPosition, number>;
      dip_half: Record<TemplateTopPosition, number>;
    }
  >();

  const heights: HeightDipPoint[] = [];
  let totalSets = 0;
  let totalPos1Missing = 0;
  const totalVerified: Record<TemplateTopPosition, number> = { 1: 0, 3: 0, 7: 0, 15: 0 };

  for (const h of ordered) {
    for (const pos of TEMPLATE_TOP_POSITIONS) {
      const ref = h.node_ref[pos];
      if (ref !== null) nodeSamples[pos].push(ref);
    }

    const hDips: [number, number, number, number] = [0, 0, 0, 0];
    const hCompared: [number, number, number, number] = [0, 0, 0, 0];
    let hPos1Missing = 0;
    let hSets = 0;

    for (const f of h.feeds) {
      let acc = feedAccum.get(f.feed);
      if (!acc) {
        acc = {
          feed: f.feed,
          heights_seen: 0,
          sets: 0,
          pos1_not_in_mempool: 0,
          verified: { 1: 0, 3: 0, 7: 0, 15: 0 },
          missing_fee: { 1: 0, 3: 0, 7: 0, 15: 0 },
          rates: { 1: [], 3: [], 7: [], 15: [] },
          compared: { 1: 0, 3: 0, 7: 0, 15: 0 },
          below_ref: { 1: 0, 3: 0, 7: 0, 15: 0 },
          above_ref: { 1: 0, 3: 0, 7: 0, 15: 0 },
          dip_half: { 1: 0, 3: 0, 7: 0, 15: 0 },
        };
        feedAccum.set(f.feed, acc);
      }
      acc.heights_seen++;
      acc.sets += f.sets;
      acc.pos1_not_in_mempool += f.pos1_not_in_mempool;
      hSets += f.sets;
      hPos1Missing += f.pos1_not_in_mempool;
      totalSets += f.sets;
      totalPos1Missing += f.pos1_not_in_mempool;

      TEMPLATE_TOP_POSITIONS.forEach((pos, idx) => {
        acc!.verified[pos] += f.verified[pos];
        acc!.missing_fee[pos] += f.missing_fee[pos];
        totalVerified[pos] += f.verified[pos];
        const ref = h.node_ref[pos];
        for (const r of f.rates[pos]) {
          acc!.rates[pos].push(r);
          if (ref !== null && ref > 0) {
            acc!.compared[pos]++;
            hCompared[idx]++;
            if (r < ref * BELOW_REF_RATIO) acc!.below_ref[pos]++;
            if (r > ref * ABOVE_REF_RATIO) acc!.above_ref[pos]++;
            if (r < ref * DIP_RATIO) {
              acc!.dip_half[pos]++;
              hDips[idx]++;
            }
          }
        }
      });
    }

    if (h.ref_time_ms > 0) {
      heights.push({
        h: h.height,
        t: Math.round(h.ref_time_ms / 1000),
        ref: [h.node_ref[1], h.node_ref[3], h.node_ref[7], h.node_ref[15]],
        dips: hDips,
        compared: hCompared,
        pos1_missing: hPos1Missing,
        sets: hSets,
      });
    }
  }

  const node_ref = {} as Record<TemplateTopPosition, NodeRefPositionSummary>;
  for (const pos of TEMPLATE_TOP_POSITIONS) {
    const s = nodeSamples[pos].sort((a, b) => a - b);
    node_ref[pos] = {
      heights: s.length,
      p25: roundRate(quantile(s, 0.25)),
      p50: roundRate(quantile(s, 0.5)),
      p75: roundRate(quantile(s, 0.75)),
    };
  }

  const feeds: FeedTemplateTopSummary[] = [...feedAccum.values()]
    .map((acc) => {
      const positions = {} as Record<TemplateTopPosition, FeedPositionStats>;
      for (const pos of TEMPLATE_TOP_POSITIONS) {
        const s = acc.rates[pos].sort((a, b) => a - b);
        positions[pos] = {
          verified: acc.verified[pos],
          coverage: acc.sets > 0 ? acc.verified[pos] / acc.sets : 0,
          measured: s.length,
          missing_fee: acc.missing_fee[pos],
          p25: roundRate(quantile(s, 0.25)),
          p50: roundRate(quantile(s, 0.5)),
          p75: roundRate(quantile(s, 0.75)),
          compared: acc.compared[pos],
          below_ref: acc.below_ref[pos],
          above_ref: acc.above_ref[pos],
          dip_half: acc.dip_half[pos],
        };
      }
      return {
        feed: acc.feed,
        heights_seen: acc.heights_seen,
        sets: acc.sets,
        pos1_not_in_mempool: acc.pos1_not_in_mempool,
        positions,
      };
    })
    .sort((a, b) => b.sets - a.sets || a.feed.localeCompare(b.feed));

  return {
    node_ref,
    feeds,
    heights,
    undecoded_heights,
    totals: {
      heights_in_window: Math.max(0, toHeight - fromHeight + 1),
      heights_decoded: decodedHeights.filter((h) => h >= fromHeight && h <= toHeight).length,
      heights_loaded: ordered.length,
      sets: totalSets,
      pos1_not_in_mempool: totalPos1Missing,
      verified: totalVerified,
    },
  };
}
