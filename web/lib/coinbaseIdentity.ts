import { coinbaseTagText, parseCoinbase, type ParsedCoinbase } from "../utils/coinbaseParser";

/**
 * Pure coinbase-tag identity matching and run-length aggregation for /api/coinbase-identity and /v/coinbase-identity
 * (#227; docs/methodology.md, "Coinbase identity").
 *
 * Raw coinbase tag strings are too fragmented to colour directly (counters, nonces, regional suffixes). Matching the
 * whole parsed scriptSig decoded as UTF-8 (with extranonce bytes zeroed out so per-connection bytes never match)
 * against the public pool tag list (mempool `pools-v2.json`: literal tags, then regexes) maps each template to a pool
 * identity or marks it unmatched. Unmatched tags keep a sanitized plain-text sample (`coinbaseTagText`) for hover
 * inspection (never HTML), matched entries drop `raw_tag` to keep memory small, and unparseable coinbases are counted
 * explicitly instead of being dropped silently.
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
const UTF8 = new TextDecoder("utf-8", { fatal: false });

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
  /** Sanitized plain-text ASCII tag sample (<= 80 chars, control chars stripped), kept only when unmatched. */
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
  /** Kept only when `identity === null && !unparsed` to keep hourly cache RAM small. */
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
  /** Number of time buckets in which this feed transitioned identity (per connection or across a connection handover). */
  switches: number;
  /** Sorted 0-based bucket indices where this feed transitioned identity (length equals `switches`). */
  switch_buckets: number[];
  /** True when the feed switched identity or had connections disagreeing simultaneously. */
  changed: boolean;
  /** True when two or more connections of this feed disagreed on identity at the same time. */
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
  /** Set when a background/warmup batch failed so clients stop endless polling and can show a retry state. */
  load_error?: string;
  /** Per-bucket count of distinct feeds whose coinbase identity transitioned in that bucket. */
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

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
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
 * Decode the whole coinbase scriptSig as UTF-8 with extranonce1/extranonce2 byte ranges zeroed out first, matching
 * `createPoolIdentifier` in `lib/coinbasePayer.ts` (so tags inside auxpow bytes, after random push-header bytes, or
 * mixing ASCII and non-ASCII characters all match, while per-connection extranonce bytes never can).
 */
function scriptSigUtf8WithoutExtranonce(
  coinbase1Hex: string,
  extranonce1Hex: string,
  extranonce2Length: number,
  coinbase2Hex: string,
  parsed: ParsedCoinbase,
): string {
  const sig = parsed.scriptSig;
  if (!sig || sig.end <= sig.start) return "";
  const rawHex = coinbase1Hex + extranonce1Hex + "00".repeat(extranonce2Length) + coinbase2Hex;
  const sigHex = rawHex.slice(sig.start * 2, sig.end * 2);
  if (!sigHex) return "";
  const sigBytes = hexToBytes(sigHex);
  const zeroRange = (r: { start: number; end: number }) => {
    const lo = Math.max(sig.start, r.start) - sig.start;
    const hi = Math.min(sig.end, r.end) - sig.start;
    for (let i = lo; i < hi; i++) sigBytes[i] = 0;
  };
  zeroRange(parsed.extranonce1);
  zeroRange(parsed.extranonce2);
  return UTF8.decode(sigBytes).replace(/\n/g, "");
}

/** Match scriptSig UTF-8 text against compiled pool rules: literal `tags` first, then `regexes`, in pool id order. */
export function matchPoolTagText(
  scriptSigText: string,
  matcher: readonly CompiledPoolTagRule[],
): string | null {
  if (!scriptSigText) return null;
  for (const rule of matcher) {
    for (const tag of rule.tags) {
      if (scriptSigText.includes(tag)) return rule.name;
    }
  }
  for (const rule of matcher) {
    for (const re of rule.regexes) {
      if (re.test(scriptSigText)) return rule.name;
    }
  }
  return null;
}

/** Parse one template's coinbase and match its scriptSig (UTF-8, extranonce zeroed) against the compiled pool list. */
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
  const scriptSigText = scriptSigUtf8WithoutExtranonce(
    coinbase1Hex,
    extranonce1Hex,
    usedEn2Len,
    coinbase2Hex,
    parsed,
  );
  const identity = matchPoolTagText(scriptSigText, matcher);
  // Drop rawTag for matched entries to keep hourly cache RAM small; keep sanitized coinbaseTagText for unmatched display.
  const rawTag = identity === null ? sanitizeRawTag(coinbaseTagText(parsed, MAX_RAW_TAG_LEN + 8), MAX_RAW_TAG_LEN) : null;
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

function identityKey(identity: string | null): string {
  return identity === null ? "__unmatched__" : `id:${identity}`;
}

export interface HourlyConnState {
  connIdx: number;
  hourIdx: number;
  firstKey: string;
  lastKey: string;
  firstMs: number;
  transitionMs: number;
}

/**
 * O(hours × connections) per-UTC-hour transition and split analyzer for one feed:
 * - Per-connection chronological transitions (mid-hour `firstKey !== lastKey`, or cross-hour `firstKey !== prevLastKey`),
 *   deduplicated into one feed-level transition per bucket so synchronized multi-connection switches count once.
 * - Handover switches only when all connections carrying the previous uniform identity have ended and a replacement
 *   connection starts on a different identity (brief gaps during a steady split never fire phantom switches).
 * - Split detection compares `(firstKey, lastKey)` pairs within each UTC hour so jittered millisecond midpoints on a
 *   shared A -> B transition stay `split: false`, while genuine concurrent disagreement flags `split: true`.
 */
export function analyzeFeedTransitions(
  hourlyByConn: readonly (readonly HourlyConnState[])[],
  fromMs: number,
  bucketMs: number,
  buckets: number,
): { switchBuckets: number[]; split: boolean } {
  const switchSet = new Set<number>();
  const byHour = new Map<number, HourlyConnState[]>();

  // 1. Per-connection chronological transitions + index by UTC hour
  for (const connHours of hourlyByConn) {
    let prevLastKey: string | null = null;
    for (const hr of connHours) {
      let list = byHour.get(hr.hourIdx);
      if (!list) {
        list = [];
        byHour.set(hr.hourIdx, list);
      }
      list.push(hr);

      if (prevLastKey !== null && hr.firstKey !== prevLastKey) {
        switchSet.add(bucketIndexForTime(hr.firstMs, fromMs, bucketMs, buckets));
      }
      if (hr.firstKey !== hr.lastKey) {
        switchSet.add(bucketIndexForTime(hr.transitionMs, fromMs, bucketMs, buckets));
      }
      prevLastKey = hr.lastKey;
    }
  }

  if (byHour.size === 0) {
    return { switchBuckets: [], split: false };
  }

  const sortedHours = [...byHour.keys()].sort((a, b) => a - b);
  const hourSummaries = sortedHours.map((hourIdx) => {
    const active = byHour.get(hourIdx)!;
    const startIds = new Set<string>();
    const endIds = new Set<string>();
    let minFirstMs = Infinity;
    for (const hr of active) {
      startIds.add(hr.firstKey);
      endIds.add(hr.lastKey);
      if (hr.firstMs < minFirstMs) minFirstMs = hr.firstMs;
    }
    return { hourIdx, active, startIds, endIds, minFirstMs };
  });

  // 2. Per-UTC-hour handover switch detection & concurrent split detection
  let split = false;
  let prevUniformEndId: string | null = null;

  for (let i = 0; i < hourSummaries.length; i++) {
    const cur = hourSummaries[i];

    // Handover: only when previous state was uniform (all active conns agreed) and current hour starts & ends uniform
    // on a different identity (all connections on the old identity have ended).
    if (cur.endIds.size === 1) {
      const onlyEnd = cur.endIds.values().next().value as string;
      if (cur.startIds.size === 1) {
        const onlyStart = cur.startIds.values().next().value as string;
        if (prevUniformEndId !== null && onlyStart !== prevUniformEndId) {
          switchSet.add(bucketIndexForTime(cur.minFirstMs, fromMs, bucketMs, buckets));
        }
      }
      prevUniformEndId = onlyEnd;
    } else {
      // Split hour: do not fire a handover, and clear uniform state so brief gaps during a steady split cannot fire
      // phantom transitions.
      prevUniformEndId = null;
    }

    // Split: requires >= 2 active connections in this UTC hour disagreeing
    if (!split && cur.active.length >= 2) {
      if (cur.startIds.size > 1 && cur.endIds.size > 1) {
        split = true;
      } else if (cur.startIds.size === 1 && cur.endIds.size > 1) {
        // One connection transitioned while another stayed on the start identity: only non-split if the next adjacent
        // hour converges uniformly to a single end identity (boundary-straddling synced switch).
        const next = hourSummaries[i + 1];
        const converged =
          next !== undefined &&
          next.hourIdx === cur.hourIdx + 1 &&
          next.endIds.size === 1 &&
          cur.endIds.has(next.endIds.values().next().value as string);
        if (!converged) split = true;
      } else if (cur.startIds.size > 1 && cur.endIds.size === 1) {
        // Connections started different but ended on the same identity: only non-split if the immediately preceding
        // hour started uniformly (boundary-straddling synced switch completing in this hour).
        const prev = hourSummaries[i - 1];
        const fromBoundarySwitch =
          prev !== undefined &&
          prev.hourIdx === cur.hourIdx - 1 &&
          prev.startIds.size === 1 &&
          cur.startIds.has(prev.startIds.values().next().value as string);
        if (!fromBoundarySwitch) split = true;
      }
    }
  }

  return { switchBuckets: [...switchSet].sort((a, b) => a - b), split };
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
    loadError?: string;
    generatedAt?: number;
  },
): CoinbaseIdentityResponse {
  const safeBuckets = Math.max(1, Math.floor(buckets));
  const spanMs = Math.max(1, toMs - fromMs);
  const bucketMs = spanMs / safeBuckets;
  const mergeGapMs = Math.max(bucketMs * 1.5, 2 * HOUR_MS);

  // Group entries by feed -> connection key ("site\0replica")
  interface ClipEntry extends HourConnectionEntry {
    hour_idx: number;
  }
  const byFeed = new Map<
    string,
    Map<string, { site: string; replica: string; entries: ClipEntry[] }>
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
    const sampleHourIdx = Math.floor(s.hour_ms / HOUR_MS);
    for (const e of s.entries) {
      if (e.count <= 0) continue;
      if (e.to_ms < fromMs || e.from_ms >= toMs) continue;
      conn.entries.push({
        hour_idx: sampleHourIdx,
        from_ms: Math.max(fromMs, e.from_ms),
        to_ms: Math.min(toMs - 1, Math.max(fromMs, e.to_ms)),
        count: e.count,
        identity: e.identity,
        raw_tag: e.identity === null && !e.unparsed ? e.raw_tag : null,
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

    const sortedConns = [...connMap.values()].sort(
      (a, b) => a.site.localeCompare(b.site) || a.replica.localeCompare(b.replica),
    );
    const hourlyByConn: HourlyConnState[][] = [];

    sortedConns.forEach((conn, connIdx) => {
      if (conn.entries.length === 0) return;
      conn.entries.sort((a, b) => a.from_ms - b.from_ms || a.to_ms - b.to_ms);

      // Build run-length segments, breaking whenever there is an empty bucket gap or a > mergeGapMs break.
      const segments: IdentitySegment[] = [];
      const hourMap = new Map<number, HourlyConnState>();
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

        if (!e.unparsed) {
          const key = identityKey(e.identity);
          const hStart = Math.floor(e.from_ms / HOUR_MS);
          const hEnd = Math.floor(e.to_ms / HOUR_MS);
          const loH = Math.min(e.hour_idx, hStart);
          const hiH = Math.max(e.hour_idx, hEnd);
          for (let h = loH; h <= hiH; h++) {
            const existing = hourMap.get(h);
            if (!existing) {
              const firstInH = Math.max(e.from_ms, h * HOUR_MS);
              hourMap.set(h, {
                connIdx,
                hourIdx: h,
                firstKey: key,
                lastKey: key,
                firstMs: firstInH,
                transitionMs: firstInH,
              });
            } else {
              if (existing.lastKey !== key) {
                existing.transitionMs = Math.max(existing.firstMs, e.from_ms);
              }
              existing.lastKey = key;
            }
          }
        }
      }

      const connHours = [...hourMap.values()].sort((a, b) => a.hourIdx - b.hourIdx);
      hourlyByConn.push(connHours);
      connections.push({
        site: conn.site,
        replica: conn.replica,
        total_templates: connTotal,
        segments,
      });
    });

    if (connections.length === 0) continue;

    const { switchBuckets, split } = analyzeFeedTransitions(hourlyByConn, fromMs, bucketMs, safeBuckets);
    for (const b of switchBuckets) {
      bucketSwitchFeeds[b].add(feedName);
    }
    const switches = switchBuckets.length;

    feeds.push({
      feed: feedName,
      total_templates: totalTemplates,
      identities: [...matchedIdentities].sort((a, b) => a.localeCompare(b)),
      switches,
      switch_buckets: switchBuckets,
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

  const response: CoinbaseIdentityResponse = {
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
  if (meta.loadError) response.load_error = meta.loadError;
  return response;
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
