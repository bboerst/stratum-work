import { describe, expect, it } from "vitest";
import {
  CHUNK_HEIGHTS,
  chunkHeights,
  chunkHeightsNewestFirst,
  classifyCandidate,
  DEFAULT_LAG_THRESHOLD_MS,
  deriveTipDisagreement,
  type CandidateDisagreementRow,
  type HeightCoverageRow,
} from "../tipDisagreement";

// Synthetic pool names only (public repository).
const cov = (height: number, pool: string, o: Partial<HeightCoverageRow> = {}): HeightCoverageRow => ({
  height,
  pool,
  timed_conns: 2,
  vpn_conns: 0,
  templates: 10,
  ...o,
});

const ev = (height: number, pool: string, o: Partial<CandidateDisagreementRow> = {}): CandidateDisagreementRow => ({
  height,
  pool,
  conn: 2,
  timing: true,
  kind: "old_tip",
  reverted: false,
  lag_ms: 4_500,
  reconnect: false,
  resend: false,
  delayed_copy: false,
  clean_jobs: true,
  empty: false,
  ...o,
});

describe("classifyCandidate", () => {
  it("flags persistent old-tip work at or above threshold, and filters brief propagation lag below it", () => {
    expect(classifyCandidate(ev(100, "Pool Alpha", { lag_ms: DEFAULT_LAG_THRESHOLD_MS }))).toBe("flagged");
    expect(classifyCandidate(ev(100, "Pool Alpha", { lag_ms: DEFAULT_LAG_THRESHOLD_MS - 1 }))).toBe("brief_lag");
    expect(classifyCandidate(ev(100, "Pool Alpha", { lag_ms: 150 }))).toBe("brief_lag");
    expect(classifyCandidate(ev(100, "Pool Alpha", { lag_ms: 3_500 }), 5_000)).toBe("brief_lag");
  });

  it("always flags fresh same-connection reversions even under the cross-connection threshold", () => {
    expect(classifyCandidate(ev(100, "Pool Alpha", { kind: "reversion", reverted: true, lag_ms: 250 }))).toBe("flagged");
    expect(classifyCandidate(ev(100, "Pool Alpha", { kind: "stale_parent", reverted: true, lag_ms: 120 }))).toBe("flagged");
  });

  it("excludes reconnects, stuck re-sends and delayed copies before timing checks", () => {
    expect(classifyCandidate(ev(100, "Pool Alpha", { reconnect: true, reverted: true, lag_ms: 20_000 }))).toBe("reconnect");
    expect(classifyCandidate(ev(100, "Pool Alpha", { resend: true, reverted: true, lag_ms: 20_000 }))).toBe("resend");
    expect(classifyCandidate(ev(100, "Pool Alpha", { delayed_copy: true, lag_ms: 15_000 }))).toBe("delayed_copy");
    expect(classifyCandidate(ev(100, "Pool Alpha", { kind: "stale_parent", delayed_copy: true, lag_ms: 12_000 }))).toBe("delayed_copy");
    // Precedence: reconnect > resend > delayed_copy
    expect(classifyCandidate(ev(100, "Pool Alpha", { reconnect: true, resend: true, delayed_copy: true }))).toBe("reconnect");
    expect(classifyCandidate(ev(100, "Pool Alpha", { resend: true, delayed_copy: true }))).toBe("resend");
  });

  it("never uses VPN receive times for cross-connection lag, while keeping untimed intra-connection reversions", () => {
    expect(classifyCandidate(ev(100, "Pool Alpha", { timing: false, reverted: false, lag_ms: null }))).toBe("untimed_skip");
    expect(classifyCandidate(ev(100, "Pool Alpha", { timing: false, reverted: false, lag_ms: 9_000 }))).toBe("untimed_skip");
    expect(
      classifyCandidate(ev(100, "Pool Alpha", { timing: false, kind: "reversion", reverted: true, lag_ms: null })),
    ).toBe("flagged");
  });
});

describe("chunkHeights / chunkHeightsNewestFirst", () => {
  it("groups contiguous heights into chunks of at most CHUNK_HEIGHTS (23) so h-1 scans stay <= 24", () => {
    expect(CHUNK_HEIGHTS).toBe(23);
    expect(chunkHeights([])).toEqual([]);
    expect(chunkHeights([10])).toEqual([{ from: 10, to: 10 }]);
    const seq50 = Array.from({ length: 50 }, (_, i) => 1000 + i);
    expect(chunkHeights(seq50)).toEqual([
      { from: 1000, to: 1022 },
      { from: 1023, to: 1045 },
      { from: 1046, to: 1049 },
    ]);
    expect(chunkHeightsNewestFirst(seq50)).toEqual([
      { from: 1027, to: 1049 },
      { from: 1004, to: 1026 },
      { from: 1000, to: 1003 },
    ]);
    expect(chunkHeights([105, 100, 101, 101, 104, 106], CHUNK_HEIGHTS)).toEqual([
      { from: 100, to: 101 },
      { from: 104, to: 106 },
    ]);
  });
});

describe("deriveTipDisagreement", () => {
  it("separates genuine reversions, persistent old-tip lag and stale-parent splits from filtered noise including delayed copies", () => {
    const res = deriveTipDisagreement({
      from_height: 900_001,
      to_height: 900_004,
      tip_height: 900_004,
      coverage: [
        cov(900_001, "Pool Alpha", { timed_conns: 3, vpn_conns: 1 }),
        cov(900_002, "Pool Alpha", { timed_conns: 3, vpn_conns: 1 }),
        // 900_003 missing for Pool Alpha -> gap
        cov(900_004, "Pool Alpha", { timed_conns: 2, vpn_conns: 0 }),
        cov(900_001, "Pool Beta", { timed_conns: 1, vpn_conns: 0 }),
        cov(900_002, "Pool Beta", { timed_conns: 1, vpn_conns: 0 }),
        cov(900_003, "Pool Beta", { timed_conns: 1, vpn_conns: 0 }),
        cov(900_004, "Pool Beta", { timed_conns: 1, vpn_conns: 0 }),
        cov(900_001, "Pool Gamma", { timed_conns: 0, vpn_conns: 1 }),
      ],
      events: [
        // Pool Alpha: reversion on conn b (rank 2) at 900_001 (2 templates)
        ev(900_001, "Pool Alpha", { conn: 2, kind: "reversion", reverted: true, lag_ms: 3_200, clean_jobs: true, empty: true }),
        ev(900_001, "Pool Alpha", { conn: 2, kind: "reversion", reverted: true, lag_ms: 5_800, clean_jobs: false, empty: false }),
        // Pool Alpha: persistent old-tip lag on conn c (rank 3) at 900_002
        ev(900_002, "Pool Alpha", { conn: 3, kind: "old_tip", reverted: false, lag_ms: 2_600, clean_jobs: true, empty: true }),
        // Pool Alpha: stale-parent split at 900_004
        ev(900_004, "Pool Alpha", { conn: 2, kind: "stale_parent", reverted: false, lag_ms: 4_000 }),
        // Noise events (counted in filtered, not flagged)
        ev(900_001, "Pool Beta", { conn: 1, lag_ms: 600 }), // brief_lag
        ev(900_002, "Pool Beta", { conn: 1, delayed_copy: true, lag_ms: 14_000 }), // delayed_copy
        ev(900_002, "Pool Beta", { conn: 1, resend: true, lag_ms: 8_000 }), // resend
        ev(900_003, "Pool Beta", { conn: 1, reconnect: true, lag_ms: 12_000 }), // reconnect
        // Pool Gamma: VPN-only untimed intra-connection reversion at 900_001
        ev(900_001, "Pool Gamma", { conn: 1, timing: false, kind: "reversion", reverted: true, lag_ms: null, empty: true }),
        // Pool Gamma: VPN non-reversion skipped silently (never timed)
        ev(900_002, "Pool Gamma", { conn: 1, timing: false, kind: "old_tip", reverted: false, lag_ms: null }),
      ],
    });

    expect(res.blocks).toBe(4);
    expect(res.complete).toBe(true);
    expect(res.loaded_heights).toBe(4);
    expect(res.load_error).toBeNull();
    expect(res.filtered).toEqual({
      brief_lag_templates: 1,
      delayed_copy_templates: 1,
      resend_templates: 1,
      reconnect_templates: 1,
    });
    expect(res.coverage).toEqual({
      pools_observed: 3,
      multi_conn_pools: 1,
      single_conn_pools: 1,
      vpn_only_pools: 1,
      pools_with_vpn: 2,
      heights_with_data: 4,
    });

    // Sorted most affected first: Pool Alpha (3) -> Pool Gamma (1) -> Pool Beta (0)
    expect(res.pools.map((p) => p.pool)).toEqual(["Pool Alpha", "Pool Gamma", "Pool Beta"]);

    const alpha = res.pools[0];
    expect(alpha.observed_heights).toBe(3);
    expect(alpha.missing_heights).toEqual([900_003]);
    expect(alpha.timed_conns).toBe(3);
    expect(alpha.vpn_conns).toBe(1);
    expect(alpha.affected_heights).toBe(3);
    expect(alpha.reversion_heights).toBe(1);
    expect(alpha.old_tip_heights).toBe(1);
    expect(alpha.stale_parent_heights).toBe(1);
    expect(alpha.flagged_templates).toBe(4);
    expect(alpha.flagged_conns).toEqual(["b", "c"]);
    expect(alpha.max_lag_ms).toBe(5_800);
    expect(alpha.median_lag_ms).toBe(4_000);
    expect(alpha.events[0]).toEqual({
      height: 900_001,
      kind: "reversion",
      kinds: ["reversion"],
      conns: ["b"],
      timed: true,
      has_cross_conn: false,
      templates: 2,
      clean_jobs: 1,
      empty_only: false,
      max_lag_ms: 5_800,
      min_lag_ms: 3_200,
      span_ms: 2_600,
    });
    expect(alpha.events[1].empty_only).toBe(true);
    expect(alpha.events[1].has_cross_conn).toBe(true);
    expect(alpha.events[2].has_cross_conn).toBe(true);

    // VPN-only pool carries null lag metrics
    const gamma = res.pools[1];
    expect(gamma.affected_heights).toBe(1);
    expect(gamma.max_lag_ms).toBeNull();
    expect(gamma.median_lag_ms).toBeNull();
    expect(gamma.events[0]).toMatchObject({
      height: 900_001,
      kind: "reversion",
      conns: ["a"],
      timed: false,
      has_cross_conn: false,
      max_lag_ms: null,
      min_lag_ms: null,
      span_ms: null,
    });

    // Pool Beta had only filtered noise -> 0 affected heights
    const beta = res.pools[2];
    expect(beta.affected_heights).toBe(0);
    expect(beta.events).toEqual([]);
  });

  it("handles an empty window cleanly with zero pools and zero counts", () => {
    const res = deriveTipDisagreement({
      from_height: 100,
      to_height: 123,
      tip_height: 123,
      coverage: [],
      events: [],
    });
    expect(res.blocks).toBe(24);
    expect(res.pools).toEqual([]);
    expect(res.coverage.pools_observed).toBe(0);
    expect(res.filtered).toEqual({
      brief_lag_templates: 0,
      delayed_copy_templates: 0,
      resend_templates: 0,
      reconnect_templates: 0,
    });
  });

  it("maps connection ranks > 26 using connectionLabel and prioritises reversion over old_tip at the same height", () => {
    const res = deriveTipDisagreement({
      from_height: 500,
      to_height: 500,
      tip_height: 500,
      coverage: [cov(500, "Pool Delta", { timed_conns: 2 })],
      events: [
        ev(500, "Pool Delta", { conn: 27, kind: "old_tip", lag_ms: 3_000 }),
        ev(500, "Pool Delta", { conn: 2, kind: "reversion", reverted: true, lag_ms: 1_500 }),
      ],
    });
    expect(res.pools[0].events[0].kind).toBe("reversion");
    expect(res.pools[0].events[0].kinds).toEqual(["reversion", "old_tip"]);
    expect(res.pools[0].events[0].conns).toEqual(["b", "c27"]);
    expect(res.pools[0].events[0].has_cross_conn).toBe(true);
  });
});
