/**
 * Unit and SSR tests for /v/delivery-spread: synthetic pool names only (public repo).
 * Verifies pure selector shaping (all/same_site/cross_site scopes, raw vs RTT/2 adjusted timing, sorting,
 * log domain/ticks, consistency badges, pairwise signed domains), empty/loading/error states, accessibility,
 * and 360px mobile containment inside VisualFrame.
 */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliverySpreadResponse, PoolDeliverySpread } from "@/lib/deliverySpread";
import type { DeliverySpreadView } from "../../framework/data";
import {
  MIN_AXIS_MS,
  consistencyLabel,
  fmtMs,
  fmtPct,
  fmtSignedMs,
  pairSignedDomain,
  shapeDeliverySpread,
  spreadLogDomain,
  spreadLogTicks,
} from "../selectors";

const mockUseDeliverySpread = vi.fn<() => DeliverySpreadView>();
let mockWidth = 800;

vi.mock("../../framework/data", () => ({
  useDeliverySpread: () => mockUseDeliverySpread(),
}));

vi.mock("../../framework/useElementWidth", () => ({
  useElementWidth: () => ({ ref: { current: null }, width: mockWidth }),
}));

import DeliverySpread from "../DeliverySpread";

function makePool(over: Partial<PoolDeliverySpread> & { pool: string }): PoolDeliverySpread {
  return {
    sites: ["site-1", "site-2"],
    connections: [
      {
        label: "a",
        site: "site-1",
        replica: "0",
        heights: 24,
        raw: { heights: 24, median_offset_ms: 0, p90_offset_ms: 2, first_count: 23, clear_first_count: 22, first_share: 0.9583 },
        adj: { heights: 24, median_offset_ms: 0, p90_offset_ms: 2, first_count: 22, clear_first_count: 20, first_share: 0.9167 },
        median_rtt_ms: 12,
        missing_latency: 0,
      },
      {
        label: "b",
        site: "site-1",
        replica: "1",
        heights: 24,
        raw: { heights: 24, median_offset_ms: 42, p90_offset_ms: 58, first_count: 1, clear_first_count: 0, first_share: 0.0417 },
        adj: { heights: 24, median_offset_ms: 41, p90_offset_ms: 57, first_count: 2, clear_first_count: 0, first_share: 0.0833 },
        median_rtt_ms: 13,
        missing_latency: 0,
      },
    ],
    pairs: [
      {
        a: "a",
        b: "b",
        same_site: true,
        site_a: "site-1",
        site_b: "site-1",
        n_raw: 24,
        raw_median_signed_ms: 42,
        raw_median_abs_ms: 42,
        raw_p10_signed_ms: 30,
        raw_p90_signed_ms: 58,
        raw_a_first: 23,
        raw_b_first: 0,
        raw_within_clock: 1,
        n_adj: 24,
        adj_median_signed_ms: 41,
        adj_median_abs_ms: 41,
        adj_p10_signed_ms: 29,
        adj_p90_signed_ms: 57,
        adj_a_first: 22,
        adj_b_first: 0,
        adj_within_clock: 2,
      },
    ],
    vpn_connections: 1,
    comparable_heights: 24,
    single_conn_heights: 0,
    same_template_heights: 20,
    empty_first_heights: 4,
    skipped_non_clean: 0,
    skipped_unestablished: 0,
    raw: {
      heights_compared: 24,
      heights_missing_latency: 0,
      spread_median_ms: 42,
      spread_p25_ms: 35,
      spread_p75_ms: 51,
      spread_p90_ms: 58,
      same_site_median_ms: 42,
      same_site_p25_ms: 35,
      same_site_p75_ms: 51,
      same_site_n: 24,
      cross_site_median_ms: null,
      cross_site_p25_ms: null,
      cross_site_p75_ms: null,
      cross_site_n: 0,
      within_clock_share: 0.0417,
      top_conn: "a",
      top_conn_first_share: 0.9583,
      top_conn_clear_share: 0.9167,
    },
    adj: {
      heights_compared: 24,
      heights_missing_latency: 0,
      spread_median_ms: 41,
      spread_p25_ms: 34,
      spread_p75_ms: 50,
      spread_p90_ms: 57,
      same_site_median_ms: 41,
      same_site_p25_ms: 34,
      same_site_p75_ms: 50,
      same_site_n: 24,
      cross_site_median_ms: null,
      cross_site_p25_ms: null,
      cross_site_p75_ms: null,
      cross_site_n: 0,
      within_clock_share: 0.0833,
      top_conn: "a",
      top_conn_first_share: 0.9167,
      top_conn_clear_share: 0.8333,
    },
    points: [
      { h: 900_001, r: 42, a: 41, sr: 42, sa: 41, cr: null, ca: null, eq: true, lr: "a", la: "a" },
      { h: 900_002, r: 0.2, a: 0.2, sr: 0.2, sa: 0.2, cr: null, ca: null, eq: false, lr: "a", la: "a" },
    ],
    ...over,
  };
}

function makeResponse(pools: PoolDeliverySpread[], over: Partial<DeliverySpreadResponse> = {}): DeliverySpreadResponse {
  return {
    enabled: true,
    supported: true,
    window: 72,
    tip_height: 900_072,
    from_height: 900_001,
    to_height: 900_072,
    complete: true,
    clock_bound_ms: 15,
    heights_in_window: 72,
    heights_loaded: 72,
    vpn_connections_excluded: 2,
    pools,
    single_connection_feeds: [{ pool: "Pool Solo", site: "site-1", replica: "0", heights: 72, vpn_connections: 0 }],
    totals: {
      multi_conn_pools: pools.length,
      single_conn_pools: 1,
      skipped_non_clean: 3,
      skipped_unestablished: 2,
      missing_latency_rows: 1,
    },
    generated_at: Date.UTC(2026, 11, 30, 12, 0, 0),
    ...over,
  };
}

describe("formatting and domains", () => {
  it("formats ms, signed ms, percentages, and consistency badges", () => {
    expect(fmtMs(null)).toBe("–");
    expect(fmtMs(0.01)).toBe("0 ms");
    expect(fmtMs(3.46)).toBe("3.5 ms");
    expect(fmtMs(42.4)).toBe("42 ms");
    expect(fmtMs(1450)).toBe("1.45 s");
    expect(fmtSignedMs(0)).toBe("±0 ms");
    expect(fmtSignedMs(25)).toBe("+25 ms");
    expect(fmtSignedMs(-8.2)).toBe("−8.2 ms");
    expect(fmtPct(null)).toBe("–");
    expect(fmtPct(0)).toBe("0%");
    expect(fmtPct(0.004)).toBe("<1%");
    expect(fmtPct(0.958)).toBe("96%");

    expect(consistencyLabel({ medianMs: 8, topConn: "a", topFirstShare: 0.7, topClearShare: 0.1 }, 15)).toBe("≤15 ms");
    expect(consistencyLabel({ medianMs: 42, topConn: "a", topFirstShare: 0.96, topClearShare: 0.92 }, 15)).toBe("a 96%");
    expect(consistencyLabel({ medianMs: 120, topConn: "b", topFirstShare: 0.55, topClearShare: 0.45 }, 15)).toBe("mixed (b 55%)");
  });

  it("computes log domain, ticks, and symmetric pair signed domain", () => {
    expect(spreadLogDomain([], 15)).toEqual([MIN_AXIS_MS, 200]);
    const dom = spreadLogDomain([1, 20, 80, 400, 600], 15);
    expect(dom[0]).toBe(MIN_AXIS_MS);
    expect(dom[1]).toBeGreaterThanOrEqual(500);
    expect(spreadLogTicks(dom, true).length).toBeLessThan(spreadLogTicks(dom, false).length);

    const p = makePool({ pool: "Pool Alpha" });
    const sDom = pairSignedDomain(p.pairs, "raw", 15);
    expect(sDom[0]).toBe(-sDom[1]);
    expect(sDom[1]).toBeGreaterThanOrEqual(60);
  });
});

describe("shapeDeliverySpread", () => {
  it("filters by scope, clips sub-floor dots, and sorts by spread, consistency, or name", () => {
    const fast = makePool({
      pool: "Pool Tight",
      raw: {
        ...makePool({ pool: "Pool Tight" }).raw,
        spread_median_ms: 2.1,
        same_site_median_ms: 2.1,
        cross_site_median_ms: 65,
        cross_site_n: 24,
        top_conn: "a",
        top_conn_first_share: 0.54,
        top_conn_clear_share: 0.04,
      },
      points: [{ h: 900_001, r: 2.1, a: 2.0, sr: 2.1, sa: 2.0, cr: 65, ca: 5, eq: true, lr: "a", la: "a" }],
    });
    const wide = makePool({ pool: "Pool Wide" });
    const resp = makeResponse([fast, wide]);

    const bySpread = shapeDeliverySpread(resp, "all", "raw", "spread");
    expect(bySpread.rows.map((r) => r.pool)).toEqual(["Pool Wide", "Pool Tight"]);
    // Sub-floor dot (0.2 ms < 0.5 ms) is clipped to MIN_AXIS_MS with clipped = -1
    const subDot = bySpread.rows[0].dots.find((d) => d.height === 900_002)!;
    expect(subDot.plotted).toBe(MIN_AXIS_MS);
    expect(subDot.clipped).toBe(-1);
    expect(subDot.sameTemplate).toBe(false);

    expect(shapeDeliverySpread(resp, "all", "raw", "consistency").rows.map((r) => r.pool)).toEqual(["Pool Wide", "Pool Tight"]);
    expect(shapeDeliverySpread(resp, "all", "raw", "name").rows.map((r) => r.pool)).toEqual(["Pool Tight", "Pool Wide"]);

    // Cross-site scope drops Pool Wide (which has cross_site_n = 0) and reports unscopedCount = 1
    const cross = shapeDeliverySpread(resp, "cross_site", "raw", "spread");
    expect(cross.rows.map((r) => r.pool)).toEqual(["Pool Tight"]);
    expect(cross.unscopedCount).toBe(1);
  });
});

describe("DeliverySpread component SSR & 360px containment", () => {
  const defaultSettings = { window: "72", scope: "all", timing: "raw", sort: "spread" } as const;

  beforeEach(() => {
    mockWidth = 800;
    mockUseDeliverySpread.mockReset();
  });

  it("renders loading, error with retry, and empty DB states cleanly", () => {
    mockUseDeliverySpread.mockReturnValue({ data: null, loading: true, error: null, retry: vi.fn() });
    const loadingHtml = renderToStaticMarkup(
      React.createElement(DeliverySpread, { settings: defaultSettings, instanceKey: "ds-1", standalone: true }),
    );
    expect(loadingHtml).toContain("Loading per-connection delivery spread");

    mockUseDeliverySpread.mockReturnValue({ data: null, loading: false, error: "Request timed out", retry: vi.fn() });
    const errHtml = renderToStaticMarkup(
      React.createElement(DeliverySpread, { settings: defaultSettings, instanceKey: "ds-2", standalone: true }),
    );
    expect(errHtml).toContain('role="alert"');
    expect(errHtml).toContain("Retry");

    mockUseDeliverySpread.mockReturnValue({
      data: makeResponse([], { pools: [], single_connection_feeds: [], tip_height: null, from_height: null, to_height: null }),
      loading: false,
      error: null,
      retry: vi.fn(),
    });
    const emptyHtml = renderToStaticMarkup(
      React.createElement(DeliverySpread, { settings: defaultSettings, instanceKey: "ds-3", standalone: true }),
    );
    expect(emptyHtml).toContain("No multi-connection template timing recorded yet.");
  });

  it("renders populated pools with accessible SVG, ±15 ms clock bound, VPN exclusion, and fits within 360px", () => {
    mockWidth = 360;
    const resp = makeResponse([makePool({ pool: "Pool Alpha Long Name Example" })]);
    mockUseDeliverySpread.mockReturnValue({ data: resp, loading: false, error: null, retry: vi.fn() });

    const html = renderToStaticMarkup(
      React.createElement(DeliverySpread, {
        settings: { ...defaultSettings, timing: "adj" },
        instanceKey: "ds-narrow",
        standalone: true,
      }),
    );

    expect(html).toContain('role="img"');
    expect(html).toContain("<desc");
    expect(html).toContain('width="360"');
    expect(html).toContain("±15 ms clock");
    expect(html).toContain("modelled (RTT/2)");
    expect(html).toContain("2 VPN connections excluded from timing");
    expect(html).toContain("1 single-connection feed");
    expect(html).toContain("5 rows skipped");
    // Label truncated for 360px narrow mode
    expect(html).toContain("Pool Alpha …");
    // Never overflows 360px via a wider SVG width attribute
    const widths = [...html.matchAll(/<svg[^>]*width="(\d+)"/g)].map((m) => Number(m[1]));
    expect(widths.length).toBeGreaterThan(0);
    for (const w of widths) expect(w).toBeLessThanOrEqual(360);
  });
});
