/**
 * Pure aggregation tests for Delivery spread (web/lib/deliverySpread.ts): synthetic pools and connections only.
 * Verifies spread/IQR/median math, same-site vs cross-site pair splits, win-rate & >15 ms clear-win consistency,
 * RTT/2 adjusted mode + missing latency tracking, VPN exclusion counts, single-connection feeds, and clean_jobs /
 * established-connection filtering.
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
      const sameTpl = idx < 3; // height 103 has different templates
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

    // Raw stats
    expect(alpha.raw.spread_median_ms).toBe(80);
    expect(alpha.raw.same_site_median_ms).toBe(30);
    expect(alpha.raw.cross_site_median_ms).toBe(65); // pairs (a,c)=80 and (b,c)=50 -> median 65
    expect(alpha.raw.within_clock_share).toBe(0);
    expect(alpha.raw.top_conn).toBe("a");
    expect(alpha.raw.top_conn_first_share).toBe(1);
    expect(alpha.raw.top_conn_clear_share).toBe(1); // beats b by 30 ms > 15 ms

    // Latency-adjusted (-RTT/2, modelled) stats: c's extra 50 ms RTT/2 cancels, leaving 30 ms spread
    expect(alpha.adj.spread_median_ms).toBe(30);
    expect(alpha.adj.same_site_median_ms).toBe(30);
    expect(alpha.adj.cross_site_median_ms).toBe(15); // pairs (a,c)=30 and (b,c)=0 -> median 15
    expect(alpha.adj.top_conn).toBe("a");
    expect(alpha.adj.top_conn_first_share).toBe(1);
    expect(alpha.adj.top_conn_clear_share).toBe(1);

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

  it("tracks within-clock ties, missing latency rows, skipped non-clean/unestablished rows, and single-connection feeds", () => {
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
          // Pool Solo: only 1 direct connection
          mkRow({ height: 200, source_id: 20, pool: "Pool Solo", site: "site-1", replica: "0", label: "a", received_us: BASE_US + 1_000 }),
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
        ],
      },
    ];

    const res = aggregateDeliverySpread(heights, 24, 201, 200, 201, true);
    expect(res.pools).toHaveLength(1);
    expect(res.single_connection_feeds).toEqual([
      { pool: "Pool Solo", site: "site-1", replica: "0", heights: 1, vpn_connections: 1 },
    ]);
    expect(res.vpn_connections_excluded).toBe(1);
    expect(res.totals).toEqual({
      multi_conn_pools: 1,
      single_conn_pools: 1,
      skipped_non_clean: 1,
      skipped_unestablished: 1,
      missing_latency_rows: 1,
    });

    const tight = res.pools[0];
    expect(tight.raw.heights_compared).toBe(2);
    expect(tight.raw.spread_median_ms).toBe(5); // median of [4, 6]
    expect(tight.raw.within_clock_share).toBe(1);
    expect(tight.raw.top_conn_clear_share).toBe(0); // neither beat the other by > 15 ms

    // Height 200 omitted from adjusted mode because connection a lacked latency_ms
    expect(tight.adj.heights_compared).toBe(1);
    expect(tight.adj.heights_missing_latency).toBe(1);
    expect(tight.adj.spread_median_ms).toBe(6);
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
    expect(res.pools[0].raw.spread_median_ms).toBe(25);
    expect(res.totals.skipped_unestablished).toBe(0);
  });
});
