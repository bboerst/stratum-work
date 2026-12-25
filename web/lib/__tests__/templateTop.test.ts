/**
 * Pure domain tests for lib/templateTop.ts: quantiles, node mempool reference (alive window, parent-block exclusion,
 * ancestor-score ordering, CPFP deepest-first ancestor insertion, dedup), timeable-only ref_time with block fallback,
 * per-height assembly (verified_to gating, off-mempool pos-1 counting vs missing fee), chunking, and range aggregation.
 */
import { describe, expect, it } from "vitest";
import {
  aggregateTemplateTop,
  buildHeightTemplateTop,
  chunkHeights,
  medianTimeableMs,
  nodeMempoolReference,
  quantile,
  type FeedDecodeRow,
  type MempoolParentLink,
  type MempoolTopRow,
  type TxFeeLookup,
} from "../templateTop";

const tx = (n: number) => n.toString(16).padStart(64, "0");

describe("quantile", () => {
  it("handles empty, single, and interpolated multi-element arrays", () => {
    expect(quantile([], 0.5)).toBeNull();
    expect(quantile([7], 0.25)).toBe(7);
    expect(quantile([10, 20, 30, 40], 0.25)).toBe(17.5);
    expect(quantile([10, 20, 30, 40], 0.5)).toBe(25);
    expect(quantile([10, 20, 30, 40], 0.75)).toBe(32.5);
  });
});

describe("nodeMempoolReference", () => {
  it("selects positions 1, 3, 7, 15 by ancestor score, excludes parent-block and non-alive txs, and deduplicates txids", () => {
    const parentHash = "aa".repeat(32);
    const refMs = 1_000_000;
    const rows: MempoolTopRow[] = [
      // Mined in parent block h - 1 -> excluded even though removed_at > refMs
      { txid: tx(999), first_seen_ms: 900_000, removed_at_ms: 1_005_000, rate: 500, score: 500, ancestor_count: 1, block_hash: parentHash },
      // Entered after refMs -> excluded
      { txid: tx(998), first_seen_ms: 1_000_001, removed_at_ms: null, rate: 400, score: 400, ancestor_count: 1, block_hash: null },
      // Removed at or before refMs -> excluded
      { txid: tx(997), first_seen_ms: 800_000, removed_at_ms: 1_000_000, rate: 350, score: 350, ancestor_count: 1, block_hash: null },
    ];
    // 16 alive transactions: score = 100 - i, own rate = (100 - i) / 2
    for (let i = 0; i < 16; i++) {
      rows.push({
        txid: tx(i + 1),
        first_seen_ms: 500_000,
        removed_at_ms: null,
        rate: (100 - i) / 2,
        score: 100 - i,
        ancestor_count: 1,
        block_hash: null,
      });
    }
    // Duplicate stay for tx(1) with lower score -> should not occupy position 2
    rows.push({ txid: tx(1), first_seen_ms: 400_000, removed_at_ms: null, rate: 50, score: 99.5, ancestor_count: 1, block_hash: null });

    const ref = nodeMempoolReference(rows, [], refMs, parentHash);
    // Position 1 = i=0 (rate 50), pos 3 = i=2 (rate 49), pos 7 = i=6 (rate 47), pos 15 = i=14 (rate 43)
    expect(ref).toEqual({ 1: 50, 3: 49, 7: 47, 15: 43 });
  });

  it("inserts unconfirmed CPFP ancestors deepest-first before the child so a low-fee parent sits at position 1 without creating a false dip", () => {
    const refMs = 1_000_000;
    const grandParent = tx(1); // own rate 1 sat/vB
    const parent = tx(2);      // own rate 2 sat/vB
    const child = tx(3);       // own rate 200 sat/vB, highest ancestor score = 90
    const rows: MempoolTopRow[] = [
      { txid: child, first_seen_ms: 900_000, removed_at_ms: null, rate: 200, score: 90, ancestor_count: 3, block_hash: null },
      { txid: tx(4), first_seen_ms: 850_000, removed_at_ms: null, rate: 50, score: 50, ancestor_count: 1, block_hash: null },
      { txid: parent, first_seen_ms: 800_000, removed_at_ms: null, rate: 2, score: 1.5, ancestor_count: 2, block_hash: null },
      { txid: grandParent, first_seen_ms: 700_000, removed_at_ms: null, rate: 1, score: 1, ancestor_count: 1, block_hash: null },
    ];
    const parents: MempoolParentLink[] = [
      {
        child_txid: child,
        child_first_seen_ms: 900_000,
        parent_txid: parent,
        parent_first_seen_ms: 800_000,
        parent_removed_at_ms: null,
        parent_rate: 2,
        parent_ancestor_count: 2,
        parent_block_hash: null,
      },
      {
        child_txid: parent,
        child_first_seen_ms: 800_000,
        parent_txid: grandParent,
        parent_first_seen_ms: 700_000,
        parent_removed_at_ms: null,
        parent_rate: 1,
        parent_ancestor_count: 1,
        parent_block_hash: null,
      },
    ];

    // Order must be: [grandParent (1), parent (2), child (200), tx(4) (50)]
    const ref = nodeMempoolReference(rows, parents, refMs, null);
    expect(ref).toEqual({ 1: 1, 3: 200, 7: null, 15: null });

    // A pool placing grandParent at position 1 and child at position 3 matches node_ref -> 0 dips!
    const txFees = new Map<string, TxFeeLookup>([
      [grandParent, { found: true, rate: 1 }],
      [child, { found: true, rate: 200 }],
    ]);
    const decodes: FeedDecodeRow[] = [
      { height: 600, feed: "Feed CPFP", verified_to: 3, timeable_received_ms: refMs, tx1: grandParent, tx3: child, tx7: null, tx15: null },
    ];
    const h600 = buildHeightTemplateTop(600, decodes, txFees, rows, parents, null, refMs);
    const agg = aggregateTemplateTop([h600], [600], 600, 600);
    expect(agg.feeds[0].positions[1]).toMatchObject({ p50: 1, compared: 1, dip_half: 0, below_ref: 0 });
    expect(agg.feeds[0].positions[3]).toMatchObject({ p50: 200, compared: 1, dip_half: 0, below_ref: 0 });
  });

  it("excludes ancestors mined in the parent block h - 1", () => {
    const parentBlock = "bb".repeat(32);
    const refMs = 1_000_000;
    const rows: MempoolTopRow[] = [
      { txid: tx(10), first_seen_ms: 900_000, removed_at_ms: null, rate: 80, score: 80, ancestor_count: 2, block_hash: null },
    ];
    const parents: MempoolParentLink[] = [
      {
        child_txid: tx(10),
        child_first_seen_ms: 900_000,
        parent_txid: tx(9),
        parent_first_seen_ms: 800_000,
        parent_removed_at_ms: 1_005_000,
        parent_rate: 1,
        parent_ancestor_count: 1,
        parent_block_hash: parentBlock, // mined in h - 1 -> must NOT be inserted
      },
    ];
    expect(nodeMempoolReference(rows, parents, refMs, parentBlock)).toEqual({ 1: 80, 3: null, 7: null, 15: null });
  });

  it("terminates safely if corrupted parent links contain a cycle", () => {
    const refMs = 1_000_000;
    const rows: MempoolTopRow[] = [
      { txid: tx(1), first_seen_ms: 900_000, removed_at_ms: null, rate: 50, score: 50, ancestor_count: 2, block_hash: null },
      { txid: tx(2), first_seen_ms: 900_000, removed_at_ms: null, rate: 25, score: 25, ancestor_count: 2, block_hash: null },
    ];
    const cyclicParents: MempoolParentLink[] = [
      { child_txid: tx(1), child_first_seen_ms: 900_000, parent_txid: tx(2), parent_first_seen_ms: 900_000, parent_removed_at_ms: null, parent_rate: 25, parent_ancestor_count: 2, parent_block_hash: null },
      { child_txid: tx(2), child_first_seen_ms: 900_000, parent_txid: tx(1), parent_first_seen_ms: 900_000, parent_removed_at_ms: null, parent_rate: 50, parent_ancestor_count: 2, parent_block_hash: null },
    ];
    expect(nodeMempoolReference(rows, cyclicParents, refMs, null)).toEqual({ 1: 25, 3: null, 7: null, 15: null });
  });
});

describe("medianTimeableMs", () => {
  it("uses timeable receive times only and falls back to block time when all sets are VPN-only", () => {
    const vpnOnly: FeedDecodeRow[] = [
      { height: 1, feed: "Feed V", verified_to: 1, timeable_received_ms: null, tx1: tx(1), tx3: null, tx7: null, tx15: null },
    ];
    expect(medianTimeableMs(vpnOnly, 1_700_000_500_000)).toBe(1_700_000_500_000);
    expect(medianTimeableMs(vpnOnly, null)).toBeNull();

    const mixed: FeedDecodeRow[] = [
      ...vpnOnly,
      { height: 1, feed: "Feed A", verified_to: 1, timeable_received_ms: 1_700_000_100_000, tx1: tx(1), tx3: null, tx7: null, tx15: null },
      { height: 1, feed: "Feed B", verified_to: 1, timeable_received_ms: 1_700_000_300_000, tx1: tx(1), tx3: null, tx7: null, tx15: null },
    ];
    expect(medianTimeableMs(mixed, 1_700_000_999_000)).toBe(1_700_000_300_000);
  });
});

describe("buildHeightTemplateTop & aggregateTemplateTop", () => {
  it("tracks verified_to coverage, off-mempool pos-1 separately from missing fee, dips, and undecoded height gaps", () => {
    const refRows: MempoolTopRow[] = Array.from({ length: 15 }, (_, i) => ({
      txid: tx(100 + i),
      first_seen_ms: 1_700_000_000_000 - 10_000,
      removed_at_ms: null,
      rate: 100 - i * 4, // pos1=100, pos3=92, pos7=76, pos15=44
      score: 100 - i * 4,
      ancestor_count: 1,
      block_hash: null,
    }));

    const txFees = new Map<string, TxFeeLookup>([
      [tx(1), { found: true, rate: 100 }],   // matches ref
      [tx(2), { found: true, rate: 20 }],    // dip (<50% of 100)
      [tx(3), { found: true, rate: null }],  // in mempool, fee NULL (missing_fee, NOT pos1_not_in_mempool)
      // tx(4) absent from map -> pos1_not_in_mempool AND missing_fee
      [tx(10), { found: true, rate: 90 }],
      [tx(11), { found: true, rate: 75 }],
      [tx(12), { found: true, rate: 40 }],
    ]);

    const decodes: FeedDecodeRow[] = [
      // Feed Alpha: 2 sets (one verified to 15, one verified to 3 with low pos-1 dip)
      { height: 500, feed: "Feed Alpha", verified_to: 15, timeable_received_ms: 1_700_000_000_000, tx1: tx(1), tx3: tx(10), tx7: tx(11), tx15: tx(12) },
      { height: 500, feed: "Feed Alpha", verified_to: 3, timeable_received_ms: 1_700_000_005_000, tx1: tx(2), tx3: tx(10), tx7: null, tx15: null },
      // Feed Beta: 2 sets (one with pos-1 fee NULL, one with pos-1 not in mempool)
      { height: 500, feed: "Feed Beta", verified_to: 1, timeable_received_ms: 1_700_000_010_000, tx1: tx(3), tx3: null, tx7: null, tx15: null },
      { height: 500, feed: "Feed Beta", verified_to: 1, timeable_received_ms: 1_700_000_015_000, tx1: tx(4), tx3: null, tx7: null, tx15: null },
    ];

    const h500 = buildHeightTemplateTop(500, decodes, txFees, refRows, [], null, null);
    // Window 500..502, where height 501 is undecoded and 502 is decoded with 0 sets
    const h502 = buildHeightTemplateTop(502, [], txFees, refRows, [], null, null);
    const agg = aggregateTemplateTop([h500, h502], [500, 502], 500, 502);

    expect(agg.undecoded_heights).toEqual([501]);
    expect(agg.node_ref[1]).toEqual({ heights: 1, p25: 100, p50: 100, p75: 100 });
    expect(agg.node_ref[15]).toEqual({ heights: 1, p25: 44, p50: 44, p75: 44 });

    const alpha = agg.feeds.find((f) => f.feed === "Feed Alpha")!;
    expect(alpha.sets).toBe(2);
    expect(alpha.pos1_not_in_mempool).toBe(0);
    expect(alpha.positions[1]).toMatchObject({ verified: 2, coverage: 1, measured: 2, missing_fee: 0, p50: 60, compared: 2, dip_half: 1, below_ref: 1 });
    expect(alpha.positions[3]).toMatchObject({ verified: 2, coverage: 1, measured: 2, p50: 90 });
    expect(alpha.positions[7]).toMatchObject({ verified: 1, coverage: 0.5, measured: 1, p50: 75 });
    expect(alpha.positions[15]).toMatchObject({ verified: 1, coverage: 0.5, measured: 1, p50: 40 });

    const beta = agg.feeds.find((f) => f.feed === "Feed Beta")!;
    expect(beta.sets).toBe(2);
    expect(beta.pos1_not_in_mempool).toBe(1);
    expect(beta.positions[1]).toMatchObject({ verified: 2, coverage: 1, measured: 0, missing_fee: 2, p50: null });
    expect(beta.positions[3]).toMatchObject({ verified: 0, coverage: 0, measured: 0, missing_fee: 0 });
    expect(agg.totals).toMatchObject({ heights_in_window: 3, heights_decoded: 2, heights_loaded: 2, sets: 4, pos1_not_in_mempool: 1 });
  });
});

describe("chunkHeights", () => {
  it("groups heights into <= maxChunk ranges ordered newest-first", () => {
    expect(chunkHeights([], 24)).toEqual([]);
    expect(chunkHeights([100, 101, 123, 124, 150], 24)).toEqual([
      [150, 150],
      [124, 124],
      [100, 123],
    ]);
  });
});
