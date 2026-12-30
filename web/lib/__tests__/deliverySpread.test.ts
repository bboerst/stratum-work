/**
 * Pure aggregation tests for Delivery spread (web/lib/deliverySpread.ts): synthetic pools and connections only.
 * Verifies spread/IQR/median math, strictly scoped all/same_site/cross_site stats (leader, within-clock share,
 * same-template flag), RTT/2 adjusted mode + missing latency tracking, VPN exclusion counts, single-connection vs
 * uncomparable multi-connection feeds, and clean_jobs / established-connection filtering.
 */
import { describe, expect, it } from "vitest";
import {
  CLOCK_BOUND_MS,
  aggregateDeliverySpread,
  chunkHeights,
  median,
  quantile,
  type DirectFirstRow,
  type HeightDeliveryData,
} from "../deliverySpread";

const BASE_US = 1_798_000_000_000_000; // arbitrary synthetic epoch µs

function mkRow(over: Partial<DirectFirstRow> & Pick<DirectFirstRow, "height" | "source_id" | "pool" | "site" | "replica" | "label" | "received_us">): DirectFirstRow {
  return {
    clean_jobs: true,
    latency_ms: 10,
    is_empty: false,
    tpl_key: "same-tpl-hash",
    prev_active: true,
    ...over,
  };
}

describe("quantile, median, and chunkHeights", () => {
  it("computes linear-interpolated quantiles and handles empty/singleton inputs", () => {
    expect(median([])).toBeNull();
    expect(quantile([], 0.5)).toBeNull();
    expect(median([42])).toBe(42);
    expect(median([10, 30, 20])).toBe(20);
    expect(quantile([0, 10, 20, 30], 0.25)).toBe(7.5);
    expect(quantile([0, 10, 20, 30], 0.75)).toBe(22.5);
  });

  it("splits heights into newest-first <= maxSpan chunks", () => {
    expect(chunkHeights([], 24)).toEqual([]);
    const hs = Array.from({ length: 50 }, (_, i) => 900_001 + i);
    const chunks = chunkHeights(hs, 24);
    expect(chunks).toEqual([
      [900_049, 900_050],
      [900_025, 900_048],
      [900_001, 900_024],
    ]);
    for (const [lo, hi] of chunks) expect(hi - lo + 1).toBeLessThanOrEqual(24);
  });
});

describe("aggregateDeliverySpread", () => {
  it("computes per-connection offsets, same-site vs cross-site pairs, and consistent leader stats", () => {
    // Pool Alpha has 3 direct connections: a (site-1/0), b (site-1/1), c (site-2/0).
    // Across 4 heights: a is earliest every time, b lags by +30 ms (same-site), c lags by +80 ms raw (cross-site).
    // RTT/2: a=5 ms, b=5 ms, c=55 ms -> adjusted times: a=-5, b=+25 (+30 ms), c=+25 (+30 ms)!
    const heights: HeightDeliveryData[] = [100, 101, 102, 103].map((h, idx) => {
      const t0 = BASE_US + idx * 600_000_000;
      const sameTpl = idx < 3; // height 103 has different templates on b
      return {
        height: h,
        final: true,
        vpn_sources_by_pool: { "Pool Alpha": [901, 902] },
        rows: [
          mkRow({ height: h, source_id: 1, pool: "Pool Alpha", site: "site-1", replica: "0", label: "a", received_us: t0, latency_ms: 5, tpl_key: "k1" }),
          mkRow({ height: h, source_id: 2, pool: "Pool Alpha", site: "site-1", replica: "1", label: "b", received_us: t0 + 30_000, latency_ms: 5, tpl_key: sameTpl ? "k1" : "k2" }),
          mkRow({ height: h, source_id: 3, pool: "Pool Alpha", site: "site-2", replica: "0", label: "c", received_us: t0 + 80_000, latency_ms: 55, tpl_key: "k1", is_empty: idx === 0 }),
        ],
      };
    });

    const res = aggregateDeliverySpread(heights, 24, 103, 100, 103, true);
    expect(res.clock_bound_ms).toBe(CLOCK_BOUND_MS);
    expect(res.vpn_connections_excluded).toBe(2);
    expect(res.pools).toHaveLength(1);

    const alpha = res.pools[0];
    expect(alpha.pool).toBe("Pool Alpha");
    expect(alpha.sites).toEqual(["site-1", "site-2"]);
    expect(alpha.vpn_connections).toBe(2);
    expect(alpha.comparable_heights).toBe(4);
    expect(alpha.same_template_heights).toBe(3);
    expect(alpha.empty_first_heights).toBe(1);

    // Raw stats per scope
    expect(alpha.raw.all.spread_median_ms).toBe(80);
    expect(alpha.raw.same_site.spread_median_ms).toBe(30);
    expect(alpha.raw.cross_site.spread_median_ms).toBe(65); // median of per-height median([80, 50]) = 65
    expect(alpha.raw.all.within_clock_share).toBe(0);
    expect(alpha.raw.all.top_conn).toBe("a");
    expect(alpha.raw.all.top_conn_first_share).toBe(1);
    expect(alpha.raw.all.top_conn_clear_share).toBe(1); // beats b by 30 ms > 15 ms

    // Latency-adjusted (-RTT/2, modelled) stats: c's extra 50 ms RTT/2 cancels, leaving 30 ms spread
    expect(alpha.adj.all.spread_median_ms).toBe(30);
    expect(alpha.adj.same_site.spread_median_ms).toBe(30);
    expect(alpha.adj.cross_site.spread_median_ms).toBe(15); // per-height median([30, 0]) = 15
    expect(alpha.adj.all.top_conn).toBe("a");
    expect(alpha.adj.all.top_conn_first_share).toBe(1);
    expect(alpha.adj.all.top_conn_clear_share).toBe(1);

    // Per-connection offsets & RTTs
    const connA = alpha.connections.find((c) => c.label === "a")!;
    const connB = alpha.connections.find((c) => c.label === "b")!;
    const connC = alpha.connections.find((c) => c.label === "c")!;
    expect(connA.raw.median_offset_ms).toBe(0);
    expect(connA.raw.first_count).toBe(4);
    expect(connA.median_rtt_ms).toBe(10);
    expect(connB.raw.median_offset_ms).toBe(30);
    expect(connC.raw.median_offset_ms).toBe(80);
    expect(connC.adj.median_offset_ms).toBe(30);
    expect(connC.median_rtt_ms).toBe(110);

    // Pairwise signed gaps (same-site pair sorted first)
    const ab = alpha.pairs.find((p) => p.a === "a" && p.b === "b")!;
    expect(ab.same_site).toBe(true);
    expect(ab.raw_median_signed_ms).toBe(30);
    expect(ab.raw_a_first).toBe(4);
    expect(ab.raw_b_first).toBe(0);
    expect(ab.raw_within_clock).toBe(0);

    // Points preserve same-template flag
    expect(alpha.points.map((p) => p.eq)).toEqual([true, true, true, false]);
  });

  it("computes same_site leader, within-15ms share, and same_template strictly from same-site connections", () => {
    // Pool Split: a & b at site-1 arrive only 4 ms apart with IDENTICAL template k1 (a always ahead by 4 ms),
    // while c at site-2 arrives 60 ms EARLIER than both with a DIFFERENT template k2!
    // - `all` scope: leader = c (100% clear), within_clock_share = 0, eq = false
    // - `same_site` scope: leader = a (NEVER c!), within_clock_share = 1 (4 ms <= 15 ms), seq = true, same_template_heights = 3!
    // - `cross_site` scope: leader = c (100% clear), within_clock_share = 0, ceq = false, same_template_heights = 0!
    const heights: HeightDeliveryData[] = [300, 301, 302].map((h, i) => {
      const t0 = BASE_US + i * 600_000_000;
      return {
        height: h,
        final: true,
        vpn_sources_by_pool: {},
        rows: [
          mkRow({ height: h, source_id: 1, pool: "Pool Split", site: "site-1", replica: "0", label: "a", received_us: t0 + 60_000, latency_ms: 10, tpl_key: "k1" }),
          mkRow({ height: h, source_id: 2, pool: "Pool Split", site: "site-1", replica: "1", label: "b", received_us: t0 + 64_000, latency_ms: 10, tpl_key: "k1" }),
          mkRow({ height: h, source_id: 3, pool: "Pool Split", site: "site-2", replica: "0", label: "c", received_us: t0, latency_ms: 10, tpl_key: "k2" }),
        ],
      };
    });

    const res = aggregateDeliverySpread(heights, 24, 302, 300, 302, true);
    const p = res.pools[0];

    // All scope sees c leading by 60 ms with different templates
    expect(p.raw.all.top_conn).toBe("c");
    expect(p.raw.all.top_conn_clear_share).toBe(1);
    expect(p.raw.all.within_clock_share).toBe(0);
    expect(p.raw.all.same_template_heights).toBe(0);
    expect(p.points.every((pt) => pt.eq === false && pt.lr === "c")).toBe(true);

    // Same-site scope sees ONLY {a, b}: a leads (not c), 4 ms <= 15 ms -> within_clock_share = 1, identical templates -> seq = true
    expect(p.raw.same_site.top_conn).toBe("a");
    expect(p.raw.same_site.top_conn_first_share).toBe(1);
    expect(p.raw.same_site.top_conn_clear_share).toBe(0); // 4 ms <= 15 ms
    expect(p.raw.same_site.within_clock_share).toBe(1);
    expect(p.raw.same_site.spread_median_ms).toBe(4);
    expect(p.raw.same_site.same_template_heights).toBe(3);
    expect(p.points.every((pt) => pt.seq === true && pt.slr === "a")).toBe(true);

    // Cross-site scope sees c leading over site-1 by >= 60 ms with different templates
    expect(p.raw.cross_site.top_conn).toBe("c");
    expect(p.raw.cross_site.top_conn_clear_share).toBe(1);
    expect(p.raw.cross_site.within_clock_share).toBe(0);
    expect(p.raw.cross_site.same_template_heights).toBe(0);
    expect(p.points.every((pt) => pt.ceq === false && pt.clr === "c")).toBe(true);
  });

  it("credits the leading site (not a single alternating replica) in cross_site scope", () => {
    // Pool MultiSite: site-1 has 2 replicas (a, b) that alternate 50/50 within 2 ms of each other,
    // while site-2 has 1 connection (c) arriving 50 ms later on every single height (4 heights).
    // Cross-site scope MUST credit site-1 (`a+b`) at 100% first & 100% clear (NOT `mixed (a 50%)`)!
    const heights: HeightDeliveryData[] = [400, 401, 402, 403].map((h, i) => {
      const t0 = BASE_US + i * 600_000_000;
      const aFirst = i % 2 === 0;
      return {
        height: h,
        final: true,
        vpn_sources_by_pool: {},
        rows: [
          mkRow({ height: h, source_id: 1, pool: "Pool MultiSite", site: "site-1", replica: "0", label: "a", received_us: t0 + (aFirst ? 0 : 2_000), latency_ms: 5, tpl_key: "k1" }),
          mkRow({ height: h, source_id: 2, pool: "Pool MultiSite", site: "site-1", replica: "1", label: "b", received_us: t0 + (aFirst ? 2_000 : 0), latency_ms: 5, tpl_key: "k1" }),
          mkRow({ height: h, source_id: 3, pool: "Pool MultiSite", site: "site-2", replica: "0", label: "c", received_us: t0 + 50_000, latency_ms: 5, tpl_key: "k1" }),
        ],
      };
    });

    const res = aggregateDeliverySpread(heights, 24, 403, 400, 403, true);
    const p = res.pools[0];

    // All-direct sees a and b splitting 50/50 (within 2 ms of each other)
    expect(p.raw.all.top_conn_first_share).toBe(0.5);
    expect(p.raw.all.top_conn_clear_share).toBe(0);

    // Cross-site credits site-1 as `a+b` at 100% earliest AND 100% clear (>15 ms ahead of site-2)
    expect(p.raw.cross_site.top_conn).toBe("a+b");
    expect(p.raw.cross_site.top_conn_first_share).toBe(1);
    expect(p.raw.cross_site.top_conn_clear_share).toBe(1);
    expect(p.points.every((pt) => pt.clr === "a+b" && pt.cla === "a+b")).toBe(true);

    // Also verify 60% split (30% a / 30% b) vs 40% c still credits `a+b` at 60%, never `c` at 40%
    const splitHeights: HeightDeliveryData[] = [410, 411, 412, 413, 414].map((h, i) => {
      const t0 = BASE_US + i * 600_000_000;
      // Heights 0, 1: a leads; Height 2: b leads (site-1 wins 3/5 = 60%); Heights 3, 4: c leads (site-2 wins 2/5 = 40%)
      const [ta, tb, tc] =
        i < 2 ? [0, 2_000, 40_000] : i === 2 ? [2_000, 0, 40_000] : [40_000, 42_000, 0];
      return {
        height: h,
        final: true,
        vpn_sources_by_pool: {},
        rows: [
          mkRow({ height: h, source_id: 1, pool: "Pool SplitSite", site: "site-1", replica: "0", label: "a", received_us: t0 + ta, latency_ms: 5, tpl_key: "k1" }),
          mkRow({ height: h, source_id: 2, pool: "Pool SplitSite", site: "site-1", replica: "1", label: "b", received_us: t0 + tb, latency_ms: 5, tpl_key: "k1" }),
          mkRow({ height: h, source_id: 3, pool: "Pool SplitSite", site: "site-2", replica: "0", label: "c", received_us: t0 + tc, latency_ms: 5, tpl_key: "k1" }),
        ],
      };
    });
    const res2 = aggregateDeliverySpread(splitHeights, 24, 414, 410, 414, true);
    expect(res2.pools[0].raw.cross_site.top_conn).toBe("a+b");
    expect(res2.pools[0].raw.cross_site.top_conn_first_share).toBe(0.6);
    expect(res2.pools[0].raw.cross_site.top_conn_clear_share).toBe(0.6);
  });

  it("tracks within-clock ties, missing latency rows, skipped rows, single-connection vs uncomparable multi-connection feeds", () => {
    const heights: HeightDeliveryData[] = [
      {
        height: 200,
        final: true,
        vpn_sources_by_pool: { "Pool Solo": [800] },
        rows: [
          // Pool Tight: 2 connections within 4 ms (inside ±15 ms clock bound), one missing latency_ms
          mkRow({ height: 200, source_id: 10, pool: "Pool Tight", site: "site-1", replica: "0", label: "a", received_us: BASE_US, latency_ms: null }),
          mkRow({ height: 200, source_id: 11, pool: "Pool Tight", site: "site-1", replica: "1", label: "b", received_us: BASE_US + 4_000, latency_ms: 8 }),
          // Non-clean row on connection c: skipped explicitly
          mkRow({ height: 200, source_id: 12, pool: "Pool Tight", site: "site-2", replica: "0", label: "c", received_us: BASE_US + 90_000, clean_jobs: false }),
          // Unestablished connection d (prev_active = false while a, b had prev_active = true): skipped explicitly
          mkRow({ height: 200, source_id: 13, pool: "Pool Tight", site: "site-2", replica: "1", label: "d", received_us: BASE_US + 120_000, prev_active: false }),
          // Pool Solo: genuine 1 direct connection
          mkRow({ height: 200, source_id: 20, pool: "Pool Solo", site: "site-1", replica: "0", label: "a", received_us: BASE_US + 1_000 }),
          // Pool Disjoint: connection a seen only at height 200, connection b seen only at height 201 -> 2 connections, 0 comparable heights!
          mkRow({ height: 200, source_id: 30, pool: "Pool Disjoint", site: "site-1", replica: "0", label: "a", received_us: BASE_US + 2_000 }),
        ],
      },
      {
        height: 201,
        final: true,
        vpn_sources_by_pool: {},
        rows: [
          // Both connections have latency_ms here, b arrives 6 ms earlier than a (still within ±15 ms)
          mkRow({ height: 201, source_id: 10, pool: "Pool Tight", site: "site-1", replica: "0", label: "a", received_us: BASE_US + 600_006_000, latency_ms: 8 }),
          mkRow({ height: 201, source_id: 11, pool: "Pool Tight", site: "site-1", replica: "1", label: "b", received_us: BASE_US + 600_000_000, latency_ms: 8 }),
          mkRow({ height: 201, source_id: 31, pool: "Pool Disjoint", site: "site-2", replica: "0", label: "b", received_us: BASE_US + 600_002_000 }),
        ],
      },
    ];

    const res = aggregateDeliverySpread(heights, 24, 201, 200, 201, true);
    expect(res.pools).toHaveLength(1);
    expect(res.single_connection_feeds).toEqual([
      { pool: "Pool Solo", site: "site-1", replica: "0", heights: 1, vpn_connections: 1 },
    ]);
    expect(res.uncomparable_multi_feeds).toEqual([
      { pool: "Pool Disjoint", connections: 2, sites: ["site-1", "site-2"], heights: 2, vpn_connections: 0 },
    ]);
    expect(res.vpn_connections_excluded).toBe(1);
    expect(res.totals).toEqual({
      multi_conn_pools: 1,
      single_conn_pools: 1,
      uncomparable_multi_pools: 1,
      skipped_non_clean: 1,
      skipped_unestablished: 1,
      missing_latency_rows: 1,
    });

    const tight = res.pools[0];
    expect(tight.raw.all.heights_compared).toBe(2);
    expect(tight.raw.all.spread_median_ms).toBe(5); // median of [4, 6]
    expect(tight.raw.all.within_clock_share).toBe(1);
    expect(tight.raw.all.top_conn_clear_share).toBe(0); // neither beat the other by > 15 ms

    // Height 200 omitted from adjusted mode because connection a lacked latency_ms
    expect(tight.adj.all.heights_compared).toBe(1);
    expect(tight.adj.heights_missing_latency).toBe(1);
    expect(tight.adj.all.spread_median_ms).toBe(6);
    expect(tight.points[0].a).toBeNull();
    expect(tight.points[1].a).toBe(6);
  });

  it("keeps connections at collection start when no connection for a pool was active at h - 1", () => {
    const heights: HeightDeliveryData[] = [
      {
        height: 500,
        final: true,
        vpn_sources_by_pool: {},
        rows: [
          mkRow({ height: 500, source_id: 1, pool: "Pool Fresh", site: "site-1", replica: "0", label: "a", received_us: BASE_US, prev_active: false }),
          mkRow({ height: 500, source_id: 2, pool: "Pool Fresh", site: "site-1", replica: "1", label: "b", received_us: BASE_US + 25_000, prev_active: false }),
        ],
      },
    ];
    const res = aggregateDeliverySpread(heights, 24, 500, 500, 500, true);
    expect(res.pools).toHaveLength(1);
    expect(res.pools[0].raw.all.spread_median_ms).toBe(25);
    expect(res.totals.skipped_unestablished).toBe(0);
  });
});
