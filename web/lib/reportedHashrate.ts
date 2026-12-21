/**
 * Reported hashrate on the redesign's Home (#478), behind the live table's "show · reported hashrate" option: each
 * pool's hashrate as the pool reports it to a third-party pool-statistics site (reported_hashrate, written by
 * backend/reported_hashrate.py). A claim, never a measurement of ours: its own column, never mixed into shares
 * (docs/methodology.md, "Reported hashrate"). Pure, unit-tested in lib/__tests__/reportedHashrate.test.ts.
 *
 *   feed → site pool   by the pool's url as the site lists it (FEED_URLS: public websites, never endpoints),
 *                      compared without scheme, "www." or a trailing slash. A feed without an entry has no report.
 *   series             the last 7 days of the site's hourly points, averaged per 3 hours (56 points, oldest first;
 *                      null where the site has no value), in EH/s.
 *   a row              the sum over its feeds that have a report, point by point (a point is null only when no feed
 *                      has a value there).
 */

/** Feed (our pool_name) → the pool's url as the statistics site lists it. */
export const FEED_URLS: Readonly<Record<string, string>> = {
  "Foundry USA": "foundrydigital.com",
  Antpool: "antpool.com",
  K8X: "k8x.com",
  Tpool: "tpool.io",
  F2Pool: "f2pool.com",
  SpiderPool: "spiderpool.com",
  SigmaPool: "sigmapool.com",
  TrustPool: "trustpool.cc",
  ViaBTC: "viabtc.com",
  "MARA Pool": "mara.com",
  Luxor: "luxor.tech/mining",
  EMCD: "emcd.io/pool",
  SecPool: "secpool.com",
  Braiins: "braiins.com/pool",
  CloverPool: "cloverpool.com",
  Poolin: "poolin.com",
  WhiteBIT: "whitebit.com",
  Ckpool: "solo.ckpool.org",
  PublicPool: "web.public-pool.io",
  AtlasPool: "atlaspool.io",
  SoloLuck: "sololuck.io",
  Parasite: "parasite.space",
};

export const SERIES_DAYS = 7;
export const STEP_HOURS = 3;
export const POINTS = (SERIES_DAYS * 24) / STEP_HOURS;

/** "https://www.F2Pool.com/" → "f2pool.com": the url as compared. */
export function normalizeUrl(url: string): string {
  return url.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
}

/** The urls to read: every feed's, normalized. */
export const feedUrls = (): string[] => [...new Set(Object.values(FEED_URLS).map(normalizeUrl))];

export interface HourRow { url: string; at_s: number; eh: number }

export interface ReportedHashrate {
  /** The last point's hour (unix seconds); null with no rows. */
  to: number | null;
  /** Per feed, POINTS values (EH/s, oldest first; null: no value in those hours). Feeds without a report are absent. */
  feeds: Record<string, (number | null)[]>;
}

/**
 * Per feed, the 3-hour averages of the last SERIES_DAYS ending at the newest hour in `rows` (rows: url already
 * normalized, hourly). `hidden` feeds (excluded pools) are left out.
 */
export function feedSeries(rows: readonly HourRow[], hidden: ReadonlySet<string> = new Set()): ReportedHashrate {
  if (!rows.length) return { to: null, feeds: {} };
  const to = Math.max(...rows.map(r => r.at_s));
  const from = to - (SERIES_DAYS * 24 - 1) * 3600;
  const byUrl = new Map<string, { sum: number[]; n: number[] }>();
  for (const r of rows) {
    if (r.at_s < from || r.at_s > to || !Number.isFinite(r.eh)) continue;
    const i = Math.floor((r.at_s - from) / 3600 / STEP_HOURS);
    let b = byUrl.get(r.url);
    if (!b) byUrl.set(r.url, (b = { sum: Array(POINTS).fill(0), n: Array(POINTS).fill(0) }));
    b.sum[i] += r.eh;
    b.n[i] += 1;
  }
  const feeds: Record<string, (number | null)[]> = {};
  for (const [feed, url] of Object.entries(FEED_URLS)) {
    if (hidden.has(feed)) continue;
    const b = byUrl.get(normalizeUrl(url));
    if (b) feeds[feed] = b.sum.map((s, i) => (b.n[i] ? s / b.n[i] : null));
  }
  return { to, feeds };
}

/** A row's series: the point-by-point sum over the feeds with a report; null when none has one. */
export function sumSeries(feeds: readonly string[], data: ReportedHashrate | null): { series: (number | null)[]; reported: string[]; missing: string[] } | null {
  const reported = feeds.filter(f => data?.feeds[f]);
  const missing = feeds.filter(f => !data?.feeds[f]);
  if (!data || !reported.length) return null;
  const series = Array.from({ length: POINTS }, (_, i) => {
    let v: number | null = null;
    for (const f of reported) { const x = data.feeds[f][i]; if (x !== null && x !== undefined) v = (v ?? 0) + x; }
    return v;
  });
  return { series, reported, missing };
}

/** EH/s as shown: "250", "16.9", "0.06". */
export function ehText(v: number): string {
  return v >= 10 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toFixed(2);
}
