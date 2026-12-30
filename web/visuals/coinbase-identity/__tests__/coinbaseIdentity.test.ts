import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DAY_MS, HOUR_MS, type CoinbaseIdentityResponse, type FeedIdentitySeries } from "@/lib/coinbaseIdentity";
import {
  UNMATCHED_COLOR,
  bucketIndexAtX,
  bucketSwitchingFeeds,
  bucketizeFeed,
  buildLegendIdentities,
  buildStripMarks,
  filterAndSortFeeds,
  formatFeedBucketTooltip,
  formatSwitchBucketTooltip,
  identityColor,
  timeAxisTicks,
} from "../selectors";

const mockUseCoinbaseIdentity = vi.fn();
const mockUseElementWidth = vi.fn();

vi.mock("../../framework/data", () => ({
  useCoinbaseIdentity: (...args: unknown[]) => mockUseCoinbaseIdentity(...args),
}));

vi.mock("../../framework/useElementWidth", () => ({
  useElementWidth: () => mockUseElementWidth(),
}));

import CoinbaseIdentity from "../CoinbaseIdentity";

const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const T_END = T0 + 10 * DAY_MS;

function makeFeed(overrides: Partial<FeedIdentitySeries> & { feed: string }): FeedIdentitySeries {
  return {
    total_templates: 100,
    identities: ["Pool Alpha"],
    switches: 0,
    switch_buckets: [],
    changed: false,
    split: false,
    unmatched_templates: 0,
    unparsed_templates: 0,
    connections: [
      {
        site: "site-a",
        replica: "a",
        total_templates: 100,
        segments: [{ identity: "Pool Alpha", from: T0, to: T_END - 1, count: 100 }],
      },
    ],
    ...overrides,
  };
}

describe("coinbase-identity selectors", () => {
  it("splits buckets proportionally when connections disagree and preserves gaps", () => {
    const feed = makeFeed({
      feed: "Feed Split",
      changed: true,
      split: true,
      identities: ["Pool Alpha", "Pool Beta"],
      connections: [
        {
          site: "site-a",
          replica: "a",
          total_templates: 40,
          segments: [
            { identity: "Pool Alpha", from: T0, to: T0 + 2 * DAY_MS - 1, count: 20 },
            // Gap on days 2..4
            { identity: "Pool Alpha", from: T0 + 5 * DAY_MS, to: T0 + 7 * DAY_MS - 1, count: 20 },
          ],
        },
        {
          site: "site-b",
          replica: "a",
          total_templates: 20,
          segments: [{ identity: "Pool Beta", from: T0, to: T0 + 2 * DAY_MS - 1, count: 20 }],
        },
        {
          site: "site-c",
          replica: "a",
          total_templates: 20,
          segments: [{ identity: "Pool Alpha", from: T0, to: T0 + 2 * DAY_MS - 1, count: 20 }],
        },
      ],
    });

    const cells = bucketizeFeed(feed, T0, T_END, 10);
    // Bucket 0: 2 connections on Pool Alpha, 1 on Pool Beta -> 2/3 vs 1/3 split
    expect(cells[0].isSplit).toBe(true);
    expect(cells[0].slices).toHaveLength(2);
    expect(cells[0].slices[0].identity).toBe("Pool Alpha");
    expect(cells[0].slices[0].share).toBeCloseTo(2 / 3, 5);
    expect(cells[0].slices[1].identity).toBe("Pool Beta");
    expect(cells[0].slices[1].share).toBeCloseTo(1 / 3, 5);

    // Bucket 3: gap (empty slices)
    expect(cells[3].slices).toEqual([]);

    // Bucket 5 & 6: uniform single-identity run merges into 1 uniformRun mark
    const marks = buildStripMarks(cells);
    expect(marks.splitCells.map((c) => c.bucket)).toEqual([0, 1]);
    expect(marks.uniformRuns).toEqual([{ startBucket: 5, endBucket: 6, identity: "Pool Alpha", unparsed: false }]);
  });

  it("filters changed-only feeds and sorts by changes, name, or templates", () => {
    const a = makeFeed({ feed: "Feed Zulu", switches: 3, changed: true, total_templates: 50 });
    const b = makeFeed({ feed: "Feed Alpha", switches: 0, changed: false, total_templates: 500 });
    const c = makeFeed({ feed: "Feed Mid", switches: 1, split: true, changed: true, total_templates: 200 });

    expect(filterAndSortFeeds([b, c, a], false, "changes").map((f) => f.feed)).toEqual([
      "Feed Zulu",
      "Feed Mid",
      "Feed Alpha",
    ]);
    expect(filterAndSortFeeds([b, c, a], true, "changes").map((f) => f.feed)).toEqual(["Feed Zulu", "Feed Mid"]);
    expect(filterAndSortFeeds([b, c, a], false, "name").map((f) => f.feed)).toEqual([
      "Feed Alpha",
      "Feed Mid",
      "Feed Zulu",
    ]);
    expect(filterAndSortFeeds([b, c, a], false, "templates").map((f) => f.feed)).toEqual([
      "Feed Alpha",
      "Feed Mid",
      "Feed Zulu",
    ]);
  });

  it("uses neutral colour for unmatched tags and formats raw text safely in tooltips", () => {
    expect(identityColor(null, false)).toBe(UNMATCHED_COLOR);
    const feed = makeFeed({
      feed: "Feed Custom",
      identities: [],
      unmatched_templates: 15,
      connections: [
        {
          site: "site-a",
          replica: "a",
          total_templates: 15,
          segments: [{ identity: null, from: T0, to: T0 + DAY_MS - 1, count: 15, raw_tag: "<b>custom-tag</b>" }],
        },
      ],
    });
    const cells = bucketizeFeed(feed, T0, T_END, 10);
    const tip = formatFeedBucketTooltip(feed, cells[0], T0, T0 + DAY_MS);
    expect(tip).toContain("Unmatched (no pool tag match)");
    expect(tip).toContain("Raw tag: <b>custom-tag</b>");

    // Matched pool identities explicitly state "(inferred)" in hover tooltip
    const matchedFeed = makeFeed({ feed: "Feed Matched" });
    const matchedCells = bucketizeFeed(matchedFeed, T0, T_END, 10);
    const matchedTip = formatFeedBucketTooltip(matchedFeed, matchedCells[0], T0, T0 + DAY_MS);
    expect(matchedTip).toContain("Pool Alpha (inferred):");

    const gapTip = formatFeedBucketTooltip(feed, cells[5], T0 + 5 * DAY_MS, T0 + 6 * DAY_MS);
    expect(gapTip).toContain("gap");
  });

  it("produces UTC ticks without d3.scaleTime, maps coordinates, and summarizes switching feeds", () => {
    const ticks = timeAxisTicks(T0, T_END, 6);
    expect(ticks.length).toBeGreaterThanOrEqual(2);
    expect(ticks.every((t) => t >= T0 && t <= T_END)).toBe(true);
    expect(bucketIndexAtX(0, 100, 10)).toBe(0);
    expect(bucketIndexAtX(99, 100, 10)).toBe(9);

    const payload: CoinbaseIdentityResponse = {
      enabled: true,
      from: T0,
      to: T0 + 10 * HOUR_MS,
      buckets: 10,
      bucket_ms: HOUR_MS,
      earliest_ms: T0,
      tip_height: 900_000,
      complete: true,
      hours_loaded: 10,
      hours_total: 10,
      bucket_switches: [0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
      feeds: [
        makeFeed({
          feed: "Feed Switch",
          changed: true,
          switches: 1,
          switch_buckets: [2],
          identities: ["Pool Alpha", "Pool Beta"],
          connections: [
            {
              site: "site-a",
              replica: "a",
              total_templates: 20,
              segments: [
                { identity: "Pool Alpha", from: T0, to: T0 + 2 * HOUR_MS - 1, count: 10 },
                { identity: "Pool Beta", from: T0 + 2 * HOUR_MS, to: T0 + 4 * HOUR_MS - 1, count: 10 },
              ],
            },
          ],
        }),
      ],
      generated_at: T0,
    };
    const perB = bucketSwitchingFeeds(payload);
    expect(perB[2]).toEqual(["Feed Switch"]);
    expect(perB[3]).toEqual([]);
    expect(formatSwitchBucketTooltip(1, perB[2], T0 + 2 * HOUR_MS, T0 + 3 * HOUR_MS)).toContain("Feed Switch");

    // Handover switch across two connections is also reflected in bucketSwitchingFeeds
    const handoverPayload: CoinbaseIdentityResponse = {
      ...payload,
      feeds: [
        makeFeed({
          feed: "Feed Handover",
          changed: true,
          switches: 1,
          switch_buckets: [4],
          identities: ["Pool Alpha", "Pool Beta"],
          connections: [
            {
              site: "site-a",
              replica: "a",
              total_templates: 10,
              segments: [{ identity: "Pool Alpha", from: T0, to: T0 + 2 * HOUR_MS - 1, count: 10 }],
            },
            {
              site: "site-b",
              replica: "a",
              total_templates: 10,
              segments: [{ identity: "Pool Beta", from: T0 + 4 * HOUR_MS, to: T0 + 6 * HOUR_MS - 1, count: 10 }],
            },
          ],
        }),
      ],
    };
    const handoverPerB = bucketSwitchingFeeds(handoverPayload);
    expect(handoverPerB[4]).toEqual(["Feed Handover"]);
    expect(handoverPerB.flat()).toEqual(["Feed Handover"]);

    const legend = buildLegendIdentities(payload.feeds);
    expect(legend.identities).toEqual(["Pool Alpha", "Pool Beta"]);
  });
});

describe("CoinbaseIdentity SSR rendering", () => {
  const defaultSettings = { window: "30" as const, changedOnly: false, sort: "changes" as const };

  it("renders loading and error states cleanly", () => {
    mockUseElementWidth.mockReturnValue({ ref: { current: null }, width: 720 });
    mockUseCoinbaseIdentity.mockReturnValue({ data: null, loading: true, error: null, retry: () => {} });
    const loadingHtml = renderToStaticMarkup(
      React.createElement(CoinbaseIdentity, { settings: defaultSettings, instanceKey: "cb-load", standalone: true }),
    );
    expect(loadingHtml).toContain("Loading coinbase identity history");

    mockUseCoinbaseIdentity.mockReturnValue({
      data: null,
      loading: false,
      error: "Historical data is disabled on this deployment.",
      retry: () => {},
    });
    const errHtml = renderToStaticMarkup(
      React.createElement(CoinbaseIdentity, { settings: defaultSettings, instanceKey: "cb-err", standalone: true }),
    );
    expect(errHtml).toContain("Historical data is disabled");
    expect(errHtml).toContain("Retry");
  });

  it("renders populated desktop and 360px mobile layouts with accessible SVG, caveat, and zero XSS", () => {
    const payload: CoinbaseIdentityResponse = {
      enabled: true,
      from: T0,
      to: T_END,
      buckets: 10,
      bucket_ms: DAY_MS,
      earliest_ms: T0 - 30 * DAY_MS,
      tip_height: 900_000,
      complete: true,
      hours_loaded: 240,
      hours_total: 240,
      bucket_switches: [0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
      feeds: [
        makeFeed({
          feed: "Feed Alpha",
          changed: true,
          switches: 1,
          switch_buckets: [2],
          identities: ["Pool Alpha", "Pool Beta"],
          connections: [
            {
              site: "site-a",
              replica: "a",
              total_templates: 80,
              segments: [
                { identity: "Pool Alpha", from: T0, to: T0 + 2 * DAY_MS - 1, count: 30 },
                { identity: "Pool Beta", from: T0 + 2 * DAY_MS, to: T_END - 1, count: 50 },
              ],
            },
          ],
        }),
        makeFeed({
          feed: "Feed Unmatched",
          identities: [],
          unmatched_templates: 20,
          connections: [
            {
              site: "site-b",
              replica: "a",
              total_templates: 20,
              segments: [{ identity: null, from: T0, to: T_END - 1, count: 20, raw_tag: "<img src=x onerror=alert(1)>" }],
            },
          ],
        }),
      ],
      generated_at: T_END,
    };

    mockUseCoinbaseIdentity.mockReturnValue({ data: payload, loading: false, error: null, retry: () => {} });

    // Desktop width
    mockUseElementWidth.mockReturnValue({ ref: { current: null }, width: 900 });
    const desktopHtml = renderToStaticMarkup(
      React.createElement(CoinbaseIdentity, { settings: defaultSettings, instanceKey: "cb-desk", standalone: true }),
    );
    expect(desktopHtml).toContain('role="img"');
    expect(desktopHtml).toContain("<desc");
    expect(desktopHtml).toContain("Feeds changing");
    expect(desktopHtml).toContain("Feed Alpha");
    expect(desktopHtml).toContain("Feed Unmatched");
    expect(desktopHtml).toContain("Unmatched");
    expect(desktopHtml).toContain("Changed only");
    expect(desktopHtml).toContain("every collector connection");
    expect(desktopHtml).not.toContain("<img src=x");

    // 360px narrow mobile width: stacked SVG fits within 360px without horizontal overflow
    mockUseElementWidth.mockReturnValue({ ref: { current: null }, width: 328 });
    const mobileHtml = renderToStaticMarkup(
      React.createElement(CoinbaseIdentity, { settings: defaultSettings, instanceKey: "cb-mob", standalone: true }),
    );
    expect(mobileHtml).toContain('width="320"');
    expect(mobileHtml).toContain("Feeds changing per bucket");
    expect(mobileHtml).not.toContain("bg-popover");

    // Partial-load error state shows inline alert + Retry while keeping chart visible
    mockUseCoinbaseIdentity.mockReturnValue({
      data: { ...payload, complete: false, load_error: "statement timeout" },
      loading: false,
      error: "Partial history loaded (120/240 h): statement timeout",
      retry: () => {},
    });
    const partialErrHtml = renderToStaticMarkup(
      React.createElement(CoinbaseIdentity, { settings: defaultSettings, instanceKey: "cb-part", standalone: true }),
    );
    expect(partialErrHtml).toContain('role="alert"');
    expect(partialErrHtml).toContain("Partial history loaded");
    expect(partialErrHtml).toContain("Retry");
    expect(partialErrHtml).not.toContain("Loading history");
  });
});
