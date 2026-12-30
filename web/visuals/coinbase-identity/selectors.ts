import {
  DAY_MS,
  HOUR_MS,
  bucketIndexForTime,
  type CoinbaseIdentityResponse,
  type ConnectionIdentitySeries,
  type FeedIdentitySeries,
} from "@/lib/coinbaseIdentity";
import { poolColor } from "../framework/poolColors";

// Pure data shaping for Coinbase identity (/v/coinbase-identity): unit-tested in __tests__/, no React or DOM here.

export type CoinbaseIdentitySort = "changes" | "name" | "templates";

/** Neutral mid-slate for unmatched tags; readable in both dark and light themes. */
export const UNMATCHED_COLOR = "#94a3b8";
/** Distinct muted slate for templates whose coinbase failed strict parsing. */
export const UNPARSED_COLOR = "#64748b";
/** Highlight colour for the top "feeds changing identity" count bars. */
export const SWITCH_BAR_COLOR = "#f59e0b";

export function identityColor(identity: string | null, unparsed = false): string {
  if (unparsed) return UNPARSED_COLOR;
  if (identity === null) return UNMATCHED_COLOR;
  return poolColor(identity);
}

export function identityLabel(identity: string | null, unparsed = false): string {
  if (unparsed) return "Unparsed";
  return identity ?? "Unmatched";
}

export interface BucketIdentitySlice {
  identity: string | null;
  unparsed: boolean;
  /** Fraction of active connections in this bucket showing this identity (sums to 1). */
  share: number;
  count: number;
  connections: number;
  rawTags: string[];
}

export interface ConnectionBucketBreakdown {
  site: string;
  replica: string;
  identity: string | null;
  unparsed: boolean;
  count: number;
  rawTag: string | null;
}

export interface FeedBucketCell {
  bucket: number;
  slices: BucketIdentitySlice[];
  totalTemplates: number;
  activeConnections: number;
  isSplit: boolean;
  breakdown: ConnectionBucketBreakdown[];
}

export interface UniformRun {
  startBucket: number;
  endBucket: number;
  identity: string | null;
  unparsed: boolean;
}

export interface SplitCellMark {
  bucket: number;
  slices: BucketIdentitySlice[];
}

export interface StripMarks {
  uniformRuns: UniformRun[];
  splitCells: SplitCellMark[];
}

/**
 * Bucketize one feed's per-connection run-length segments across `[fromMs, toMs)` into `buckets` cells.
 * When connections disagree within a bucket, `slices` splits proportionally by connection share so disagreements are
 * visible directly on the strip. Empty buckets have `slices: []` (rendered as gaps).
 */
export function bucketizeFeed(
  feed: FeedIdentitySeries,
  fromMs: number,
  toMs: number,
  buckets: number,
): FeedBucketCell[] {
  const safeBuckets = Math.max(1, Math.floor(buckets));
  const spanMs = Math.max(1, toMs - fromMs);
  const bucketMs = spanMs / safeBuckets;

  // Per bucket -> per connection index -> map of identity key -> { identity, unparsed, count, rawTag }
  type ConnSlice = { identity: string | null; unparsed: boolean; count: number; rawTag: string | null };
  const perBucket: Map<number, Map<string, ConnSlice>>[] = Array.from({ length: safeBuckets }, () => new Map());

  feed.connections.forEach((conn, connIdx) => {
    for (const seg of conn.segments) {
      if (seg.to < fromMs || seg.from >= toMs || seg.count <= 0) continue;
      const b0 = bucketIndexForTime(Math.max(fromMs, seg.from), fromMs, bucketMs, safeBuckets);
      const b1 = bucketIndexForTime(Math.min(toMs - 1, seg.to), fromMs, bucketMs, safeBuckets);
      const coveredBuckets = Math.max(1, b1 - b0 + 1);
      const perBCount = Math.max(1, Math.round(seg.count / coveredBuckets));
      const key = seg.unparsed ? "__unparsed__" : seg.identity === null ? "__unmatched__" : `id:${seg.identity}`;

      for (let b = b0; b <= b1; b++) {
        let connMap = perBucket[b].get(connIdx);
        if (!connMap) {
          connMap = new Map();
          perBucket[b].set(connIdx, connMap);
        }
        const existing = connMap.get(key);
        if (existing) {
          existing.count += perBCount;
          if (!existing.rawTag && seg.raw_tag) existing.rawTag = seg.raw_tag;
        } else {
          connMap.set(key, {
            identity: seg.identity,
            unparsed: Boolean(seg.unparsed),
            count: perBCount,
            rawTag: seg.raw_tag ?? null,
          });
        }
      }
    }
  });

  const cells: FeedBucketCell[] = [];
  for (let b = 0; b < safeBuckets; b++) {
    const conns = perBucket[b];
    if (conns.size === 0) {
      cells.push({
        bucket: b,
        slices: [],
        totalTemplates: 0,
        activeConnections: 0,
        isSplit: false,
        breakdown: [],
      });
      continue;
    }

    const activeConnections = conns.size;
    const agg = new Map<
      string,
      { identity: string | null; unparsed: boolean; weight: number; count: number; conns: Set<number>; rawTags: Set<string> }
    >();
    const breakdown: ConnectionBucketBreakdown[] = [];
    let totalTemplates = 0;

    for (const [connIdx, sliceMap] of conns) {
      const conn = feed.connections[connIdx];
      const connShareUnit = 1 / activeConnections / Math.max(1, sliceMap.size);
      for (const [key, item] of sliceMap) {
        totalTemplates += item.count;
        breakdown.push({
          site: conn.site,
          replica: conn.replica,
          identity: item.identity,
          unparsed: item.unparsed,
          count: item.count,
          rawTag: item.rawTag,
        });
        let entry = agg.get(key);
        if (!entry) {
          entry = {
            identity: item.identity,
            unparsed: item.unparsed,
            weight: 0,
            count: 0,
            conns: new Set(),
            rawTags: new Set(),
          };
          agg.set(key, entry);
        }
        entry.weight += connShareUnit;
        entry.count += item.count;
        entry.conns.add(connIdx);
        if (item.rawTag) entry.rawTags.add(item.rawTag);
      }
    }

    const slices: BucketIdentitySlice[] = [...agg.values()]
      .map((a) => ({
        identity: a.identity,
        unparsed: a.unparsed,
        share: a.weight,
        count: a.count,
        connections: a.conns.size,
        rawTags: [...a.rawTags],
      }))
      .sort((a, b) => {
        // Matched identities first (largest share first), then unmatched, then unparsed
        const rankA = a.unparsed ? 2 : a.identity === null ? 1 : 0;
        const rankB = b.unparsed ? 2 : b.identity === null ? 1 : 0;
        if (rankA !== rankB) return rankA - rankB;
        return b.share - a.share || b.count - a.count || (a.identity ?? "").localeCompare(b.identity ?? "");
      });

    // Normalize shares to sum to 1 cleanly
    const sum = slices.reduce((acc, s) => acc + s.share, 0);
    if (sum > 0) for (const s of slices) s.share = s.share / sum;

    cells.push({
      bucket: b,
      slices,
      totalTemplates,
      activeConnections,
      isSplit: slices.length > 1,
      breakdown,
    });
  }

  return cells;
}

/** Bucketize a single connection's segments (used in the expanded per-connection detail drawer). */
export function bucketizeConnection(
  conn: ConnectionIdentitySeries,
  fromMs: number,
  toMs: number,
  buckets: number,
): FeedBucketCell[] {
  return bucketizeFeed(
    {
      feed: `${conn.site}/${conn.replica}`,
      total_templates: conn.total_templates,
      identities: [],
      switches: 0,
      changed: false,
      split: false,
      unmatched_templates: 0,
      unparsed_templates: 0,
      connections: [conn],
    },
    fromMs,
    toMs,
    buckets,
  );
}

/**
 * Collapse adjacent uniform (single-slice) cells with identical identity into one run `<rect>`, keeping split cells
 * separate so DOM node counts stay tiny even at 180 buckets × 40 feeds.
 */
export function buildStripMarks(cells: readonly FeedBucketCell[]): StripMarks {
  const uniformRuns: UniformRun[] = [];
  const splitCells: SplitCellMark[] = [];

  for (const cell of cells) {
    if (cell.slices.length === 0) continue;
    if (cell.slices.length > 1) {
      splitCells.push({ bucket: cell.bucket, slices: cell.slices });
      continue;
    }
    const only = cell.slices[0];
    const prev = uniformRuns[uniformRuns.length - 1];
    if (
      prev &&
      prev.endBucket + 1 === cell.bucket &&
      prev.identity === only.identity &&
      prev.unparsed === only.unparsed
    ) {
      prev.endBucket = cell.bucket;
    } else {
      uniformRuns.push({
        startBucket: cell.bucket,
        endBucket: cell.bucket,
        identity: only.identity,
        unparsed: only.unparsed,
      });
    }
  }
  return { uniformRuns, splitCells };
}

/** Filter and sort feeds according to viewer controls. */
export function filterAndSortFeeds(
  feeds: readonly FeedIdentitySeries[],
  changedOnly: boolean,
  sort: CoinbaseIdentitySort,
): FeedIdentitySeries[] {
  const filtered = changedOnly ? feeds.filter((f) => f.changed) : [...feeds];
  if (sort === "name") {
    filtered.sort((a, b) => a.feed.localeCompare(b.feed));
  } else if (sort === "templates") {
    filtered.sort((a, b) => b.total_templates - a.total_templates || a.feed.localeCompare(b.feed));
  } else {
    filtered.sort(
      (a, b) =>
        b.switches - a.switches ||
        Number(b.split) - Number(a.split) ||
        b.identities.length - a.identities.length ||
        b.total_templates - a.total_templates ||
        a.feed.localeCompare(b.feed),
    );
  }
  return filtered;
}

/**
 * Compute per-bucket lists of feed names whose coinbase identity changed in that bucket, for the top bar hover.
 */
export function bucketSwitchingFeeds(data: CoinbaseIdentityResponse): string[][] {
  const safeBuckets = Math.max(1, data.buckets);
  const bucketMs = Math.max(1, (data.to - data.from) / safeBuckets);
  const out: Set<string>[] = Array.from({ length: safeBuckets }, () => new Set());

  for (const feed of data.feeds) {
    if (!feed.changed && feed.switches === 0) continue;
    for (const conn of feed.connections) {
      const perB: Set<string>[] = Array.from({ length: safeBuckets }, () => new Set());
      for (const seg of conn.segments) {
        if (seg.unparsed || seg.to < data.from || seg.from >= data.to) continue;
        const b0 = bucketIndexForTime(Math.max(data.from, seg.from), data.from, bucketMs, safeBuckets);
        const b1 = bucketIndexForTime(Math.min(data.to - 1, seg.to), data.from, bucketMs, safeBuckets);
        const key = seg.identity === null ? "__unmatched__" : `id:${seg.identity}`;
        for (let b = b0; b <= b1; b++) perB[b].add(key);
      }
      let prevSig: string | null = null;
      for (let b = 0; b < safeBuckets; b++) {
        if (perB[b].size === 0) continue;
        const sorted = [...perB[b]].sort();
        const sig = sorted.join("\0");
        if (sorted.length > 1 || (prevSig !== null && prevSig !== sig)) {
          out[b].add(feed.feed);
        }
        prevSig = sig;
      }
    }
  }
  return out.map((s) => [...s].sort((a, b) => a.localeCompare(b)));
}

/** Top matched identities across visible feeds, sorted by total template volume across segments. */
export function buildLegendIdentities(
  feeds: readonly FeedIdentitySeries[],
  maxItems = 14,
): { identities: string[]; overflowCount: number; hasUnmatched: boolean; hasUnparsed: boolean } {
  const counts = new Map<string, number>();
  let hasUnmatched = false;
  let hasUnparsed = false;

  for (const f of feeds) {
    if (f.unmatched_templates > 0) hasUnmatched = true;
    if (f.unparsed_templates > 0) hasUnparsed = true;
    for (const c of f.connections) {
      for (const seg of c.segments) {
        if (seg.unparsed) hasUnparsed = true;
        else if (seg.identity === null) hasUnmatched = true;
        else counts.set(seg.identity, (counts.get(seg.identity) ?? 0) + seg.count);
      }
    }
  }

  const sorted = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name]) => name);

  return {
    identities: sorted.slice(0, maxItems),
    overflowCount: Math.max(0, sorted.length - maxItems),
    hasUnmatched,
    hasUnparsed,
  };
}

/** Even UTC tick timestamps inside `[fromMs, toMs]` using pure arithmetic (no d3.scaleTime). */
export function timeAxisTicks(fromMs: number, toMs: number, maxTicks = 6): number[] {
  const span = toMs - fromMs;
  if (span <= 0 || maxTicks <= 0) return [];
  const candidates = [
    HOUR_MS,
    3 * HOUR_MS,
    6 * HOUR_MS,
    12 * HOUR_MS,
    DAY_MS,
    2 * DAY_MS,
    3 * DAY_MS,
    5 * DAY_MS,
    7 * DAY_MS,
    10 * DAY_MS,
    14 * DAY_MS,
    15 * DAY_MS,
    30 * DAY_MS,
  ];
  const rawStep = span / Math.max(1, maxTicks);
  const step = candidates.find((c) => c >= rawStep) ?? 30 * DAY_MS;
  const first = Math.ceil(fromMs / step) * step;
  const ticks: number[] = [];
  for (let t = first; t <= toMs; t += step) {
    if (t >= fromMs && t <= toMs) ticks.push(t);
  }
  return ticks;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Short UTC label for a receive-time axis tick. */
export function formatUtcTick(ms: number, spanMs: number): string {
  const d = new Date(ms);
  const mon = MONTHS[d.getUTCMonth()];
  const day = d.getUTCDate();
  if (spanMs <= 3 * DAY_MS) {
    const hh = String(d.getUTCHours()).padStart(2, "0");
    return `${mon} ${day} ${hh}:00`;
  }
  return `${mon} ${day}`;
}

/** Full UTC date+time string for hover tooltips and detail drawers. */
export function formatUtcFull(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${y}-${m}-${day} ${hh}:${mm} UTC`;
}

/** Compact summary badge text on the right side of each feed row. */
export function formatFeedSummary(feed: FeedIdentitySeries, narrow = false): string {
  const parts: string[] = [];
  if (feed.switches > 0) {
    parts.push(`${feed.switches} ${feed.switches === 1 ? "switch" : "switches"}`);
  }
  if (feed.split) {
    parts.push("split");
  }
  if (parts.length > 0) return parts.join(" · ");
  if (feed.identities.length === 1 && feed.unmatched_templates === 0 && feed.unparsed_templates === 0) {
    return narrow ? feed.identities[0] : feed.identities[0];
  }
  if (feed.identities.length === 0 && feed.unmatched_templates > 0) {
    return "unmatched";
  }
  if (feed.identities.length === 0 && feed.unparsed_templates > 0) {
    return "unparsed";
  }
  return `${feed.identities.length} ${feed.identities.length === 1 ? "id" : "ids"}`;
}

/** Plain-text tooltip for hovering a bucket on one feed's strip (never HTML). */
export function formatFeedBucketTooltip(
  feed: FeedIdentitySeries,
  cell: FeedBucketCell,
  bucketStartMs: number,
  bucketEndMs: number,
): string {
  const lines: string[] = [
    `${feed.feed} · ${formatUtcFull(bucketStartMs)} – ${formatUtcFull(bucketEndMs)}`,
  ];
  if (cell.slices.length === 0) {
    lines.push("No templates received in this bucket (gap).");
    return lines.join("\n");
  }
  for (const s of cell.slices) {
    const pct = Math.round(s.share * 100);
    const label = identityLabel(s.identity, s.unparsed);
    const suffix = s.identity === null && !s.unparsed ? " (no pool tag match)" : "";
    lines.push(
      `${label}${suffix}: ${pct}% (${s.count.toLocaleString("en-US")} templates, ${s.connections} ${s.connections === 1 ? "conn" : "conns"})`,
    );
    if (s.identity === null && !s.unparsed && s.rawTags.length > 0) {
      lines.push(`Raw tag: ${s.rawTags[0]}`);
    }
  }
  if (cell.breakdown.length > 1) {
    lines.push("Connections:");
    for (const c of cell.breakdown.slice(0, 6)) {
      const label = identityLabel(c.identity, c.unparsed);
      lines.push(`  ${c.site}/${c.replica}: ${label} (${c.count.toLocaleString("en-US")})`);
    }
    if (cell.breakdown.length > 6) {
      lines.push(`  +${cell.breakdown.length - 6} more`);
    }
  }
  return lines.join("\n");
}

/** Plain-text tooltip for hovering a bucket on the top "feeds changing" bar. */
export function formatSwitchBucketTooltip(
  count: number,
  feedNames: readonly string[],
  bucketStartMs: number,
  bucketEndMs: number,
): string {
  const lines: string[] = [
    `${formatUtcFull(bucketStartMs)} – ${formatUtcFull(bucketEndMs)}`,
    count === 0
      ? "0 feeds changed coinbase identity in this bucket."
      : `${count} ${count === 1 ? "feed" : "feeds"} changed coinbase identity`,
  ];
  if (feedNames.length > 0) {
    const shown = feedNames.slice(0, 8).join(", ");
    lines.push(feedNames.length > 8 ? `Feeds: ${shown} (+${feedNames.length - 8} more)` : `Feeds: ${shown}`);
  }
  return lines.join("\n");
}

/** Map a local pixel x coordinate inside [0, innerW] to a 0-based bucket index. */
export function bucketIndexAtX(localX: number, innerW: number, buckets: number): number {
  if (innerW <= 0 || buckets <= 1) return 0;
  const idx = Math.floor((localX / innerW) * buckets);
  if (idx < 0) return 0;
  if (idx >= buckets) return buckets - 1;
  return idx;
}

/** Choose a clean bucket count for a given window span (<= 180 buckets). */
export function bucketsForWindowDays(days: number): number {
  if (days <= 7) return 84;   // 2-hour buckets
  if (days <= 30) return 120; // 6-hour buckets
  if (days <= 60) return 120; // 12-hour buckets
  return 90;                  // 24-hour buckets
}
