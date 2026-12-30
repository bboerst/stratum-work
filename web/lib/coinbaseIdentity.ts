import { coinbaseTagText, parseCoinbase, type ParsedCoinbase } from "../utils/coinbaseParser";

/**
 * Pure coinbase-tag identity matching and run-length aggregation for /api/coinbase-identity and /v/coinbase-identity
 * (#227; docs/methodology.md, "Coinbase identity").
 *
 * Raw coinbase tag strings are too fragmented to colour directly (counters, nonces, regional suffixes). Matching the
 * parsed scriptSig text against the public pool tag list (mempool `pools-v2.json`: literal tags, then regexes) maps
 * each template to a pool identity or marks it unmatched. Unmatched tags keep a sanitized plain-text sample for hover
 * inspection (never HTML), and unparseable coinbases are counted explicitly instead of being dropped silently.
 */

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const DEFAULT_WINDOW_DAYS = 30;
export const MIN_SPAN_MS = 60_000;
export const MAX_SPAN_MS = 90 * DAY_MS;
export const MIN_BUCKETS = 12;
export const MAX_BUCKETS = 180;
export const DEFAULT_BUCKETS = 120;
export const MAX_RAW_TAG_LEN = 80;
const MAX_REGEX_LEN = 200;
const REPAIR_MAX_EXTRANONCE2 = 16;

export interface PoolTagRule {
  id: number;
  name: string;
  tags: string[];
  regexes: string[];
}

export interface CompiledPoolTagRule {
  id: number;
  name: string;
  tags: string[];
  regexes: RegExp[];
}

export interface CoinbaseIdentityResult {
  ok: boolean;
  /** Matched pool name from the pool list, or null when unmatched / unparsed. */
  identity: string | null;
  /** Sanitized plain-text ASCII tag sample (<= 80 chars, control chars stripped), or null if absent. */
  rawTag: string | null;
  /** True when strict parsing succeeded only via unique extranonce2_length repair (0..16). */
  repaired: boolean;
  /** True when the coinbase failed strict parsing even after unique repair. */
  unparsed: boolean;
}

export interface HourConnectionEntry {
  from_ms: number;
  to_ms: number;
  count: number;
  identity: string | null;
  raw_tag: string | null;
  unparsed?: boolean;
}

export interface HourConnectionSample {
  source_id: number;
  feed: string;
  site: string;
  replica: string;
  /** UTC hour start in epoch ms (exact multiple of HOUR_MS). */
  hour_ms: number;
  entries: HourConnectionEntry[];
}

export interface IdentitySegment {
  /** Matched pool name from the public pool list, or null when unmatched/unparsed. */
  identity: string | null;
  /** Inclusive start timestamp (UTC epoch ms). */
  from: number;
  /** Inclusive end timestamp (UTC epoch ms). */
  to: number;
  /** Total templates observed in this run. */
  count: number;
  /** True when coinbases in this run failed strict parsing. */
  unparsed?: boolean;
  /** Sample redacted ASCII tag when identity is null (plain text, <= 80 chars, never HTML). */
  raw_tag?: string;
}

export interface ConnectionIdentitySeries {
  site: string;
  replica: string;
  total_templates: number;
  segments: IdentitySegment[];
}

export interface FeedIdentitySeries {
  feed: string;
  total_templates: number;
  /** Distinct matched pool identities observed on this feed (excluding null). */
  identities: string[];
  /** Number of time buckets in which at least one connection of this feed changed identity. */
  switches: number;
  /** True when the feed switched identity or had connections disagreeing within a bucket. */
  changed: boolean;
  /** True when two or more connections of this feed disagreed on identity in the same bucket. */
  split: boolean;
  unmatched_templates: number;
  unparsed_templates: number;
  connections: ConnectionIdentitySeries[];
}

export interface CoinbaseIdentityResponse {
  enabled: boolean;
  from: number;
  to: number;
  buckets: number;
  bucket_ms: number;
  earliest_ms: number | null;
  tip_height: number | null;
  complete: boolean;
  hours_loaded: number;
  hours_total: number;
  /** Per-bucket count of distinct feeds whose coinbase identity changed in that bucket. */
  bucket_switches: number[];
  feeds: FeedIdentitySeries[];
  generated_at: number;
}

/** Compile pool tag rules in id order; invalid or overly long regexes are skipped safely. */
export function compilePoolTagRules(rules: readonly PoolTagRule[]): CompiledPoolTagRule[] {
  return [...rules]
    .sort((a, b) => a.id - b.id)
    .map((r) => {
      const tags = [...new Set(r.tags.filter((t) => typeof t === "string" && t.length > 0))];
      const regexes: RegExp[] = [];
      for (const pat of r.regexes) {
        if (typeof pat !== "string" || pat.length === 0 || pat.length > MAX_REGEX_LEN) continue;
        try {
          regexes.push(new RegExp(pat, "i"));
        } catch {
          // ignore malformed third-party regex
        }
      }
      return { id: r.id, name: r.name, tags, regexes };
    });
}

/** Strip control characters, collapse whitespace, and cap length for safe plain-text tooltip rendering. */
export function sanitizeRawTag(text: string | null | undefined, maxLen = MAX_RAW_TAG_LEN): string | null {
  if (!text) return null;
  const cleaned = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

/** Parse a coinbase strictly; if stored extranonce2Length fails, try unique repair across 0..16. */
export function parseCoinbaseStrictOrRepair(
  coinbase1Hex: string,
  extranonce1Hex: string,
  extranonce2Length: number,
  coinbase2Hex: string,
): { parsed: ParsedCoinbase; repaired: boolean; usedEn2Len: number } {
  const initial = parseCoinbase(coinbase1Hex, extranonce1Hex, extranonce2Length, coinbase2Hex);
  if (initial.ok && initial.outputs.length > 0) {
    return { parsed: initial, repaired: false, usedEn2Len: extranonce2Length };
  }
  let unique: { parsed: ParsedCoinbase; len: number } | null = null;
  for (let len = 0; len <= REPAIR_MAX_EXTRANONCE2; len++) {
    if (len === extranonce2Length) continue;
    const candidate = parseCoinbase(coinbase1Hex, extranonce1Hex, len, coinbase2Hex);
    if (candidate.ok && candidate.outputs.length > 0) {
      if (unique !== null) {
        return { parsed: initial, repaired: false, usedEn2Len: extranonce2Length };
      }
      unique = { parsed: candidate, len };
    }
  }
  if (unique !== null) {
    return { parsed: unique.parsed, repaired: true, usedEn2Len: unique.len };
  }
  return { parsed: initial, repaired: false, usedEn2Len: extranonce2Length };
}

/**
 * Decode non-structural scriptSig segments (`data` and `tag` only — skipping height, auxpow, extranonce1, extranonce2,
 * pushed time, and push headers) as UTF-8 so non-ASCII or short pool tags in `pools-v2.json` still match cleanly.
 */
function scriptSigPayloadUtf8(
  coinbase1Hex: string,
  extranonce1Hex: string,
  extranonce2Length: number,
  coinbase2Hex: string,
  parsed: ParsedCoinbase,
): string {
  const segs = parsed.scriptSig?.segments;
  if (!segs || segs.length === 0) return "";
  const payloadSegs = segs.filter((s) => s.kind === "data" || s.kind === "tag");
  if (payloadSegs.length === 0) return "";
  const fullHex = coinbase1Hex + extranonce1Hex + "00".repeat(extranonce2Length) + coinbase2Hex;
  const parts: string[] = [];
  for (const s of payloadSegs) {
    const sliceHex = fullHex.slice(s.start * 2, s.end * 2);
    if (sliceHex.length >= 2) {
      parts.push(Buffer.from(sliceHex, "hex").toString("utf8").replace(/\r?\n/g, ""));
    }
  }
  return parts.join(" ");
}

/** Match tag text against compiled pool rules: literal `tags` first, then `regexes`, in pool id order. */
export function matchPoolTagText(
  asciiText: string,
  utf8FallbackText: string | null,
  matcher: readonly CompiledPoolTagRule[],
): string | null {
  if (asciiText) {
    for (const rule of matcher) {
      for (const tag of rule.tags) {
        if (asciiText.includes(tag)) return rule.name;
      }
    }
  }
  if (utf8FallbackText && utf8FallbackText !== asciiText) {
    for (const rule of matcher) {
      for (const tag of rule.tags) {
        if (utf8FallbackText.includes(tag)) return rule.name;
      }
    }
  }
  const regexInputs = utf8FallbackText && utf8FallbackText !== asciiText ? [asciiText, utf8FallbackText] : [asciiText];
  for (const rule of matcher) {
    if (rule.regexes.length === 0) continue;
    for (const re of rule.regexes) {
      for (const text of regexInputs) {
        if (text && re.test(text)) return rule.name;
      }
    }
  }
  return null;
}

/** Parse one template's coinbase and match its scriptSig tag against the compiled pool list. */
export function identifyCoinbaseTag(
  coinbase1Hex: string,
  extranonce1Hex: string,
  extranonce2Length: number,
  coinbase2Hex: string,
  matcher: readonly CompiledPoolTagRule[],
): CoinbaseIdentityResult {
  const { parsed, repaired, usedEn2Len } = parseCoinbaseStrictOrRepair(
    coinbase1Hex,
    extranonce1Hex,
    extranonce2Length,
    coinbase2Hex,
  );
  if (!parsed.ok) {
    return { ok: false, identity: null, rawTag: null, repaired: false, unparsed: true };
  }
  const fullAscii = coinbaseTagText(parsed, 512);
  let identity = matchPoolTagText(fullAscii, null, matcher);
  if (identity === null) {
    const utf8 = scriptSigPayloadUtf8(coinbase1Hex, extranonce1Hex, usedEn2Len, coinbase2Hex, parsed);
    if (utf8 && utf8 !== fullAscii) {
      identity = matchPoolTagText(fullAscii, utf8, matcher);
    }
  }
  const rawTag = sanitizeRawTag(coinbaseTagText(parsed, MAX_RAW_TAG_LEN + 8), MAX_RAW_TAG_LEN);
  return { ok: true, identity, rawTag, repaired, unparsed: false };
}

/** Clamp a timestamp inside [fromMs, toMs) to its 0-based bucket index. */
export function bucketIndexForTime(ms: number, fromMs: number, bucketMs: number, buckets: number): number {
  if (buckets <= 1 || bucketMs <= 0) return 0;
  const idx = Math.floor((ms - fromMs) / bucketMs);
  if (idx < 0) return 0;
  if (idx >= buckets) return buckets - 1;
  return idx;
}

function sameRunKind(a: IdentitySegment, b: HourConnectionEntry): boolean {
  return a.identity === b.identity && Boolean(a.unparsed) === Boolean(b.unparsed);
}

/**
 * Assemble run-length segments per feed and connection, per-bucket switch counts, and summary metrics
 * from hourly connection samples inside `[fromMs, toMs)`.
 */
export function assembleCoinbaseIdentity(
  samples: readonly HourConnectionSample[],
  fromMs: number,
  toMs: number,
  buckets: number,
  meta: {
    earliestMs: number | null;
    tipHeight: number | null;
    complete: boolean;
    hoursLoaded: number;
    hoursTotal: number;
    generatedAt?: number;
  },
): CoinbaseIdentityResponse {
  const safeBuckets = Math.max(1, Math.floor(buckets));
  const spanMs = Math.max(1, toMs - fromMs);
  const bucketMs = spanMs / safeBuckets;
  const mergeGapMs = Math.max(bucketMs * 1.5, 2 * HOUR_MS);

  // Group entries by feed -> connection key ("site\0replica")
  const byFeed = new Map<
    string,
    Map<string, { site: string; replica: string; entries: HourConnectionEntry[] }>
  >();

  for (const s of samples) {
    if (!s.feed) continue;
    let conns = byFeed.get(s.feed);
    if (!conns) {
      conns = new Map();
      byFeed.set(s.feed, conns);
    }
    const connKey = `${s.site}\0${s.replica}`;
    let conn = conns.get(connKey);
    if (!conn) {
      conn = { site: s.site, replica: s.replica, entries: [] };
      conns.set(connKey, conn);
    }
    for (const e of s.entries) {
      if (e.count <= 0) continue;
      if (e.to_ms < fromMs || e.from_ms >= toMs) continue;
      conn.entries.push({
        from_ms: Math.max(fromMs, e.from_ms),
        to_ms: Math.min(toMs - 1, Math.max(fromMs, e.to_ms)),
        count: e.count,
        identity: e.identity,
        raw_tag: e.raw_tag,
        unparsed: e.unparsed,
      });
    }
  }

  const bucketSwitchFeeds: Set<string>[] = Array.from({ length: safeBuckets }, () => new Set());
  const feeds: FeedIdentitySeries[] = [];

  for (const [feedName, connMap] of byFeed) {
    const connections: ConnectionIdentitySeries[] = [];
    const matchedIdentities = new Set<string>();
    let totalTemplates = 0;
    let unmatchedTemplates = 0;
    let unparsedTemplates = 0;

    // Per bucket: map of connection index -> set of observed non-unparsed identity keys ("id:Name" or "unmatched")
    const feedBucketConnIds: Map<number, Set<string>>[] = Array.from({ length: safeBuckets }, () => new Map());
    const feedSwitchBuckets = new Set<number>();

    const sortedConns = [...connMap.values()].sort(
      (a, b) => a.site.localeCompare(b.site) || a.replica.localeCompare(b.replica),
    );

    sortedConns.forEach((conn, connIdx) => {
      if (conn.entries.length === 0) return;
      conn.entries.sort((a, b) => a.from_ms - b.from_ms || a.to_ms - b.to_ms);

      // Build run-length segments, breaking whenever there is an empty bucket gap or a > mergeGapMs break.
      const segments: IdentitySegment[] = [];
      let connTotal = 0;

      for (const e of conn.entries) {
        connTotal += e.count;
        totalTemplates += e.count;
        if (e.unparsed) unparsedTemplates += e.count;
        else if (e.identity === null) unmatchedTemplates += e.count;
        else matchedIdentities.add(e.identity);

        const prev = segments[segments.length - 1];
        const prevEndBucket = prev ? bucketIndexForTime(prev.to, fromMs, bucketMs, safeBuckets) : -1;
        const curStartBucket = bucketIndexForTime(e.from_ms, fromMs, bucketMs, safeBuckets);
        const canMerge =
          prev !== undefined &&
          sameRunKind(prev, e) &&
          curStartBucket <= prevEndBucket + 1 &&
          e.from_ms - prev.to <= mergeGapMs;

        if (canMerge) {
          prev.to = Math.max(prev.to, e.to_ms);
          prev.count += e.count;
          if (!prev.raw_tag && e.identity === null && !e.unparsed && e.raw_tag) {
            prev.raw_tag = e.raw_tag;
          }
        } else {
          const seg: IdentitySegment = {
            identity: e.identity,
            from: e.from_ms,
            to: e.to_ms,
            count: e.count,
          };
          if (e.unparsed) seg.unparsed = true;
          if (e.identity === null && !e.unparsed && e.raw_tag) seg.raw_tag = e.raw_tag;
          segments.push(seg);
        }

        // Track bucket-level identity sets for switch & split detection (skip unparsed parse errors)
        if (!e.unparsed) {
          const idKey = e.identity === null ? "__unmatched__" : `id:${e.identity}`;
          const b0 = bucketIndexForTime(e.from_ms, fromMs, bucketMs, safeBuckets);
          const b1 = bucketIndexForTime(e.to_ms, fromMs, bucketMs, safeBuckets);
          for (let b = b0; b <= b1; b++) {
            let set = feedBucketConnIds[b].get(connIdx);
            if (!set) {
              set = new Set();
              feedBucketConnIds[b].set(connIdx, set);
            }
            set.add(idKey);
          }
        }
      }

      // Walk active buckets for this connection to detect switches
      let prevKey: string | null = null;
      for (let b = 0; b < safeBuckets; b++) {
        const set = feedBucketConnIds[b].get(connIdx);
        if (!set || set.size === 0) continue;
        const sorted = [...set].sort();
        const sig = sorted.join("\0");
        if (sorted.length > 1) {
          // Switched inside this bucket
          feedSwitchBuckets.add(b);
          bucketSwitchFeeds[b].add(feedName);
        } else if (prevKey !== null && prevKey !== sig) {
          feedSwitchBuckets.add(b);
          bucketSwitchFeeds[b].add(feedName);
        }
        prevKey = sig;
      }

      connections.push({
        site: conn.site,
        replica: conn.replica,
        total_templates: connTotal,
        segments,
      });
    });

    if (connections.length === 0) continue;

    // Detect connection disagreement ("split") within any single bucket
    let split = false;
    for (let b = 0; b < safeBuckets; b++) {
      const m = feedBucketConnIds[b];
      if (m.size < 2) continue;
      const union = new Set<string>();
      for (const s of m.values()) for (const id of s) union.add(id);
      if (union.size > 1) {
        split = true;
        break;
      }
    }

    const switches = feedSwitchBuckets.size;
    feeds.push({
      feed: feedName,
      total_templates: totalTemplates,
      identities: [...matchedIdentities].sort((a, b) => a.localeCompare(b)),
      switches,
      changed: switches > 0 || split,
      split,
      unmatched_templates: unmatchedTemplates,
      unparsed_templates: unparsedTemplates,
      connections,
    });
  }

  feeds.sort(
    (a, b) =>
      b.switches - a.switches ||
      Number(b.split) - Number(a.split) ||
      b.total_templates - a.total_templates ||
      a.feed.localeCompare(b.feed),
  );

  return {
    enabled: true,
    from: fromMs,
    to: toMs,
    buckets: safeBuckets,
    bucket_ms: bucketMs,
    earliest_ms: meta.earliestMs,
    tip_height: meta.tipHeight,
    complete: meta.complete,
    hours_loaded: meta.hoursLoaded,
    hours_total: meta.hoursTotal,
    bucket_switches: bucketSwitchFeeds.map((s) => s.size),
    feeds,
    generated_at: meta.generatedAt ?? Date.now(),
  };
}

/**
 * Group missing UTC hour indices (newest-first) into bounded DB load batches:
 * smaller batches for recent (possibly uncompressed) hours, up to 24h per batch for older compressed chunks.
 */
export function batchMissingHours(
  missingHours: readonly number[],
  recentCutoffHour: number,
  uncompressedBatchHours = 3,
  compressedBatchHours = 24,
): [number, number][] {
  if (missingHours.length === 0) return [];
  const sortedDesc = [...new Set(missingHours)].sort((a, b) => b - a);
  const batches: [number, number][] = [];
  let i = 0;
  while (i < sortedDesc.length) {
    const hi = sortedDesc[i];
    const maxLen = hi >= recentCutoffHour ? uncompressedBatchHours : compressedBatchHours;
    let lo = hi;
    let j = i + 1;
    while (j < sortedDesc.length) {
      const next = sortedDesc[j];
      const nextIsRecent = next >= recentCutoffHour;
      const hiIsRecent = hi >= recentCutoffHour;
      if (nextIsRecent !== hiIsRecent) break;
      // Keep batches contiguous (or within 1 hour) and strictly <= maxLen hours wide
      if (hi - next + 1 > maxLen || lo - next > 1) break;
      lo = next;
      j++;
    }
    batches.push([lo, hi]);
    i = j;
  }
  return batches;
}
