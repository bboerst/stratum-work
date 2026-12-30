import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as d3 from "d3";
import type { TipDisagreement } from "@/lib/tipDisagreement";
import {
  computeHeightTicks,
  eventTooltip,
  formatLag,
  formatLagExact,
  observedSpans,
  poolTooltip,
  shapeTipDisagreement,
} from "../selectors";

// Synthetic pool names only (enforced by web/visuals/__tests__/conventions.test.ts).
function sampleData(o: Partial<TipDisagreement> = {}): TipDisagreement {
  return {
    from_height: 900_001,
    to_height: 900_024,
    tip_height: 900_024,
    blocks: 24,
    lag_threshold_ms: 2_000,
    complete: true,
    loaded_heights: 24,
    load_error: null,
    pools: [
      {
        pool: "Pool Alpha",
        observed_heights: 23,
        missing_heights: [900_010],
        timed_conns: 3,
        vpn_conns: 1,
        affected_heights: 2,
        reversion_heights: 1,
        old_tip_heights: 1,
        stale_parent_heights: 0,
        flagged_templates: 3,
        flagged_conns: ["b", "c"],
        max_lag_ms: 6_400,
        median_lag_ms: 4_400,
        events: [
          {
            height: 900_005,
            kind: "old_tip",
            kinds: ["old_tip"],
            conns: ["c"],
            timed: true,
            has_cross_conn: true,
            templates: 1,
            clean_jobs: 1,
            empty_only: false,
            max_lag_ms: 2_400,
            min_lag_ms: 2_400,
            span_ms: 0,
          },
          {
            height: 900_020,
            kind: "reversion",
            kinds: ["reversion"],
            conns: ["b"],
            timed: true,
            has_cross_conn: false,
            templates: 2,
            clean_jobs: 2,
            empty_only: false,
            max_lag_ms: 6_400,
            min_lag_ms: 3_100,
            span_ms: 3_300,
          },
        ],
      },
      {
        pool: "Pool Beta",
        observed_heights: 24,
        missing_heights: [],
        timed_conns: 2,
        vpn_conns: 0,
        affected_heights: 0,
        reversion_heights: 0,
        old_tip_heights: 0,
        stale_parent_heights: 0,
        flagged_templates: 0,
        flagged_conns: [],
        max_lag_ms: null,
        median_lag_ms: null,
        events: [],
      },
      {
        pool: "Pool Gamma",
        observed_heights: 20,
        missing_heights: [900_001, 900_002, 900_003, 900_004],
        timed_conns: 0,
        vpn_conns: 1,
        affected_heights: 1,
        reversion_heights: 1,
        old_tip_heights: 0,
        stale_parent_heights: 0,
        flagged_templates: 1,
        flagged_conns: ["a"],
        max_lag_ms: null,
        median_lag_ms: null,
        events: [
          {
            height: 900_018,
            kind: "reversion",
            kinds: ["reversion"],
            conns: ["a"],
            timed: false,
            has_cross_conn: false,
            templates: 1,
            clean_jobs: 1,
            empty_only: true,
            max_lag_ms: null,
            min_lag_ms: null,
            span_ms: null,
          },
        ],
      },
    ],
    coverage: {
      pools_observed: 3,
      multi_conn_pools: 2,
      single_conn_pools: 0,
      vpn_only_pools: 1,
      pools_with_vpn: 2,
      heights_with_data: 24,
    },
    filtered: {
      brief_lag_templates: 5,
      delayed_copy_templates: 3,
      resend_templates: 2,
      reconnect_templates: 1,
    },
    ...o,
  };
}

describe("tip-disagreement selectors", () => {
  it("formats sub-block lag cleanly without trailing zeros or 1m 60s wrap bugs", () => {
    expect(formatLag(null)).toBe("–");
    expect(formatLag(420)).toBe("420 ms");
    expect(formatLag(2_000)).toBe("2 s");
    expect(formatLag(2_500)).toBe("2.5 s");
    expect(formatLag(2_350)).toBe("2.35 s");
    expect(formatLag(14_000)).toBe("14 s");
    expect(formatLag(14_200)).toBe("14.2 s");
    expect(formatLag(59_990)).toBe("1m");
    expect(formatLag(119_600)).toBe("2m");
    expect(formatLag(75_000)).toBe("1m 15s");
    expect(formatLagExact(null)).toBe("untimed (VPN)");
    expect(formatLagExact(4_820)).toContain("4,820 ms");
  });

  it("keeps x-axis ticks well spaced on 24-, 72- and 144-block windows even at narrow widths", () => {
    for (const [blocks, innerW, minGap] of [
      [24, 158, 62],
      [72, 158, 62],
      [72, 520, 76],
      [144, 520, 76],
    ] as const) {
      const from = 982_001;
      const to = from + blocks - 1;
      const x = d3.scaleLinear().domain([from - 0.5, to + 0.5]).range([0, innerW]);
      const ticks = computeHeightTicks(from, to, innerW, x, minGap);
      expect(ticks.length).toBeGreaterThanOrEqual(2);
      for (let i = 1; i < ticks.length; i++) {
        expect(x(ticks[i]) - x(ticks[i - 1])).toBeGreaterThanOrEqual(minGap * 0.74);
      }
    }
  });

  it("splits observed height ranges across missing heights so gaps render as gaps", () => {
    expect(observedSpans(100, 105, [])).toEqual([{ from: 100, to: 105 }]);
    expect(observedSpans(100, 105, [102, 103])).toEqual([
      { from: 100, to: 101 },
      { from: 104, to: 105 },
    ]);
    expect(observedSpans(100, 102, [100, 101, 102])).toEqual([]);
  });

  it("sorts by affected blocks, max lag or pool name, and tracks hidden quiet pools", () => {
    const d = sampleData();
    expect(shapeTipDisagreement(d, "affected", true).rows.map((r) => r.pool)).toEqual([
      "Pool Alpha",
      "Pool Gamma",
      "Pool Beta",
    ]);
    expect(shapeTipDisagreement(d, "lag", true).rows.map((r) => r.pool)).toEqual([
      "Pool Alpha",
      "Pool Gamma",
      "Pool Beta",
    ]);
    expect(shapeTipDisagreement(d, "pool", true).rows.map((r) => r.pool)).toEqual([
      "Pool Alpha",
      "Pool Beta",
      "Pool Gamma",
    ]);

    const affectedOnly = shapeTipDisagreement(d, "affected", false);
    expect(affectedOnly.rows.map((r) => r.pool)).toEqual(["Pool Alpha", "Pool Gamma"]);
    expect(affectedOnly.hiddenQuiet).toBe(1);
    expect(affectedOnly.anyReversions).toBe(true);
    expect(affectedOnly.anyOldTip).toBe(true);
    expect(affectedOnly.anyUntimedVpn).toBe(true);
  });

  it("explicitly labels modelled thresholds in hover tooltips for old-tip and cross-connection stale-parent events", () => {
    const d = sampleData();
    const alphaTip = poolTooltip(d.pools[0], d.blocks);
    expect(alphaTip).toContain("3 timeable connections");
    expect(alphaTip).toContain("1 untimed VPN connection");
    expect(alphaTip).toContain("Not observed at 1 block");

    const oldTipHover = eventTooltip("Pool Alpha", d.pools[0].events[0], d.lag_threshold_ms);
    expect(oldTipHover).toContain("2 s modelled threshold");
    expect(oldTipHover).toContain("cross-connection old-tip lag");

    const staleCrossHover = eventTooltip(
      "Pool Alpha",
      {
        ...d.pools[0].events[0],
        kind: "stale_parent",
        kinds: ["stale_parent"],
        has_cross_conn: true,
      },
      d.lag_threshold_ms,
    );
    expect(staleCrossHover).toContain("2 s modelled threshold");
    expect(staleCrossHover).toContain("cross-connection stale-parent lag");

    const reversionHover = eventTooltip("Pool Alpha", d.pools[0].events[1], d.lag_threshold_ms);
    expect(reversionHover).toContain("observed same-connection reversion");

    const vpnEventTip = eventTooltip("Pool Gamma", d.pools[2].events[0], d.lag_threshold_ms);
    expect(vpnEventTip).toContain("conn a");
    expect(vpnEventTip).toContain("untimed (observed on a VPN connection");
  });
});

describe("TipDisagreement component SSR, VPN styling, warming, and 360px containment", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("../../framework/data");
    vi.doUnmock("../../framework/useElementWidth");
  });

  async function renderVisual({
    view,
    width = 800,
    settings = { window: "24" as const, sort: "affected" as const, showQuiet: true },
  }: {
    view: {
      data: TipDisagreement | null;
      loading: boolean;
      warming?: boolean;
      warmupTimedOut?: boolean;
      error: string | null;
      retry: () => void;
    };
    width?: number;
    settings?: { window: "24" | "72" | "144"; sort: "affected" | "lag" | "pool"; showQuiet: boolean };
  }) {
    vi.resetModules();
    vi.doMock("../../framework/data", () => ({
      useTipDisagreement: () => ({ warming: false, warmupTimedOut: false, ...view }),
    }));
    vi.doMock("../../framework/useElementWidth", () => ({
      useElementWidth: () => ({ ref: { current: null }, width }),
    }));
    const { default: TipDisagreementView } = await import("../TipDisagreement");
    return renderToStaticMarkup(
      React.createElement(TipDisagreementView, {
        settings,
        instanceKey: "tip-disagreement-test",
        standalone: true,
      }),
    );
  }

  it("renders loading, warming, and empty-database error states cleanly", async () => {
    const loadingHtml = await renderVisual({
      view: { data: null, loading: true, error: null, retry: () => {} },
    });
    expect(loadingHtml).toContain("Loading tip disagreements");

    const emptyDbHtml = await renderVisual({
      view: { data: null, loading: false, error: "No tip disagreement data recorded yet", retry: () => {} },
    });
    expect(emptyDbHtml).toContain("No tip disagreement data recorded yet");
    expect(emptyDbHtml).toContain("Retry");

    const warmingHtml = await renderVisual({
      view: {
        data: sampleData({ complete: false, loaded_heights: 23, blocks: 72 }),
        loading: false,
        warming: true,
        error: null,
        retry: () => {},
      },
    });
    expect(warmingHtml).toContain("Loading older blocks (23 of 72 loaded)");

    const zeroPoolsHtml = await renderVisual({
      view: {
        data: sampleData({
          pools: [],
          coverage: {
            pools_observed: 0,
            multi_conn_pools: 0,
            single_conn_pools: 0,
            vpn_only_pools: 0,
            pools_with_vpn: 0,
            heights_with_data: 0,
          },
        }),
        loading: false,
        error: null,
        retry: () => {},
      },
    });
    expect(zeroPoolsHtml).toContain("No Bitcoin templates recorded between heights");
  });

  it("renders SVG with role=img, desc, hsl(var(--card)) hollow VPN marker, and all filtered noise counts", async () => {
    const html = await renderVisual({
      view: { data: sampleData(), loading: false, error: null, retry: () => {} },
      width: 760,
    });
    expect(html).toContain('role="img"');
    expect(html).toContain("<desc");
    expect(html).toContain("Pool Alpha");
    expect(html).toContain("Reversion");
    expect(html).toContain("Old-tip lag (≥ 2 s)");
    expect(html).toContain("Untimed (VPN)");
    expect(html).toContain('fill="hsl(var(--card))"');
    expect(html).not.toContain('fill="var(--card');
    expect(html).toContain(
      "filtered out: 5 under 2 s transition spread, 3 delayed copies, 2 re-sends, 1 reconnects",
    );
    expect(html).toContain('width="760"');
  });

  it("stays contained within 360px mobile viewports (294px inner width) without label/dot overlap", async () => {
    const html = await renderVisual({
      view: {
        data: sampleData({
          pools: [
            {
              ...sampleData().pools[0],
              pool: "Very Long Synthetic Pool Name",
            },
          ],
        }),
        loading: false,
        error: null,
        retry: () => {},
      },
      width: 294,
    });
    expect(html).toContain('width="294"');
    expect(html).toContain("max-w-full");
    expect(html).toContain("min-w-0");
    // 10-char truncation at 11px fits cleanly inside left=88px without touching the pool dot at -82px
    expect(html).toContain("Very Long…");
  });
});
