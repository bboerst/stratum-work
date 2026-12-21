import { describe, expect, it } from "vitest";
import { FEED_URLS, POINTS, ehText, feedSeries, normalizeUrl, sumSeries } from "../reportedHashrate";

const [feedA, feedB] = Object.keys(FEED_URLS);
const url = (f: string) => normalizeUrl(FEED_URLS[f]);
const T = 1_800_000_000 - (1_800_000_000 % 3600);

describe("reported hashrate", () => {
  it("compares urls without scheme, www or a trailing slash", () => {
    expect(normalizeUrl("https://www.Example.com/")).toBe("example.com");
    expect(normalizeUrl("http://example.com/pool")).toBe("example.com/pool");
  });

  it("averages the last 7 days per 3 hours, per mapped feed, oldest first", () => {
    const rows = [
      { url: url(feedA), at_s: T, eh: 10 }, { url: url(feedA), at_s: T - 3600, eh: 20 }, { url: url(feedA), at_s: T - 3 * 3600, eh: 7 },
      { url: url(feedA), at_s: T - 7 * 24 * 3600, eh: 99 },          // older than 7 days: left out
      { url: "not-mapped.example", at_s: T, eh: 1 },
    ];
    const r = feedSeries(rows);
    expect(r.to).toBe(T);
    expect(Object.keys(r.feeds)).toEqual([feedA]);
    const s = r.feeds[feedA];
    expect(s).toHaveLength(POINTS);
    expect(s[POINTS - 1]).toBe(15);
    expect(s[POINTS - 2]).toBe(7);
    expect(s[0]).toBeNull();
  });

  it("leaves excluded feeds out", () => {
    expect(feedSeries([{ url: url(feedA), at_s: T, eh: 1 }], new Set([feedA])).feeds).toEqual({});
  });

  it("sums a row's feeds that have a report, and lists the ones without", () => {
    const pts = (v: number | null) => Array.from({ length: POINTS }, (_, i) => (i === 0 ? null : v));
    const data = { to: T, feeds: { [feedA]: pts(2), [feedB]: Array.from({ length: POINTS }, () => 1.5) } };
    const r = sumSeries([feedA, feedB, "Z"], data)!;
    expect(r.series[0]).toBe(1.5);
    expect(r.series[1]).toBe(3.5);
    expect(r.missing).toEqual(["Z"]);
    expect(sumSeries(["Z"], data)).toBeNull();
    expect(sumSeries([feedA], null)).toBeNull();
  });

  it("formats EH/s", () => {
    expect([ehText(250.4), ehText(6.94), ehText(0.064)]).toEqual(["250", "6.9", "0.06"]);
  });
});
