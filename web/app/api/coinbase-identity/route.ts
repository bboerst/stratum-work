import { NextResponse } from "next/server";
// Relative imports so the route can be unit-tested (lib/__tests__/coinbaseIdentityRoute.test.ts)
import { enableHistoricalData } from "../../../lib/db/blocks";
import { blacklistedPoolNames } from "../../../lib/poolBlacklist";
import {
  BATCH_TIMEOUT_MS,
  getPoolTagRules,
  getTemplateTipAndBounds,
  loadCoinbaseIdentityHours,
  type TemplateTipAndBounds,
} from "../../../lib/db/coinbase-identity";
import {
  DAY_MS,
  DEFAULT_BUCKETS,
  DEFAULT_WINDOW_DAYS,
  HOUR_MS,
  MAX_BUCKETS,
  MAX_SPAN_MS,
  MIN_BUCKETS,
  MIN_SPAN_MS,
  assembleCoinbaseIdentity,
  batchMissingHours,
  compilePoolTagRules,
  type CoinbaseIdentityResponse,
  type CompiledPoolTagRule,
  type HourConnectionSample,
} from "../../../lib/coinbaseIdentity";

export const dynamic = "force-dynamic";

/**
 * Coinbase-tag identity over time per feed and collector connection (#227; lib/coinbaseIdentity.ts;
 * docs/methodology.md, "Coinbase identity"):
 *
 *   GET /api/coinbase-identity[?from=<epoch_ms>&to=<epoch_ms>&buckets=<12..180>]
 *       { enabled, from, to, buckets, bucket_ms, earliest_ms, tip_height, complete, hours_loaded, hours_total,
 *         load_error?, bucket_switches: number[],
 *         feeds: [{ feed, total_templates, identities, switches, changed, split, unmatched_templates,
 *                   unparsed_templates,
 *                   connections: [{ site, replica, total_templates,
 *                                   segments: [{ identity, from, to, count, unparsed?, raw_tag? }] }] }],
 *         generated_at }
 *
 * Caching & pool protection:
 * - Parses hourly first/last coinbase samples per connection server-side, cached per UTC hour in an LRU map
 *   (`MAX_CACHED_HOURS = 2,400`, > 90-day max span so panning into older history never evicts the current window).
 * - Settled hours (ended >= 10 min ago and >= 2 h before tip when POOL_BLACKLIST is active) are immutable;
 *   recent hours refresh after LIVE_HOUR_TTL_MS (5 min).
 * - Missing/stale hours inside `[earliest_ms, now]` load newest-first in bounded batches (<= 3 h within recent
 *   uncompressed chunks, <= 24 h on older compressed chunks) serialized through a single-flight chain so at most one
 *   DB connection is used at any instant.
 * - Batch failures record a short backoff (`ERROR_BACKOFF_MS`) and surface `load_error` (or 503 when 0 hours loaded)
 *   so clients never spin in endless `complete: false` polling loops.
 */
const COLD_WAIT_MS = 4_500;
const LIVE_HOUR_TTL_MS = 5 * 60_000;
const SETTLED_MARGIN_MS = 10 * 60_000;
const BLACKLIST_SETTLED_MARGIN_MS = 2 * HOUR_MS;
const RECENT_UNCOMPRESSED_DAYS = 8;
const POOL_RULES_TTL_MS = 10 * 60_000;
const TIP_TTL_MS = 60_000;
const ERROR_BACKOFF_MS = 15_000;
const MAX_CACHED_HOURS = 2_400;
const LOAD_ERROR_MESSAGE = "Temporarily unable to load older history slices.";

interface CachedHour {
  fetchedAt: number;
  settled: boolean;
  samples: HourConnectionSample[];
}

interface Store {
  /** Insertion-ordered LRU map keyed by UTC hour index (most recently used at the tail). */
  hours: Map<number, CachedHour>;
  poolRules: { at: number; matcher: CompiledPoolTagRule[] } | null;
  tip: { at: number; value: TemplateTipAndBounds } | null;
  inflight: Promise<void> | null;
  lastBatchError: { at: number; message: string } | null;
}

const g = globalThis as unknown as { __coinbaseIdentity?: Store };
function store(): Store {
  return (g.__coinbaseIdentity ??= {
    hours: new Map(),
    poolRules: null,
    tip: null,
    inflight: null,
    lastBatchError: null,
  });
}

function lruGet(cache: Map<number, CachedHour>, hourIdx: number): CachedHour | undefined {
  const hit = cache.get(hourIdx);
  if (hit !== undefined) {
    cache.delete(hourIdx);
    cache.set(hourIdx, hit);
  }
  return hit;
}

function lruSet(cache: Map<number, CachedHour>, hourIdx: number, entry: CachedHour): void {
  cache.delete(hourIdx);
  cache.set(hourIdx, entry);
}

function pruneHourCache(cache: Map<number, CachedHour>): void {
  while (cache.size > MAX_CACHED_HOURS) {
    const lruKey = cache.keys().next().value;
    if (lruKey === undefined) break;
    cache.delete(lruKey);
  }
}

async function getMatcher(now: number): Promise<CompiledPoolTagRule[]> {
  const st = store();
  if (st.poolRules && now - st.poolRules.at <= POOL_RULES_TTL_MS) {
    return st.poolRules.matcher;
  }
  const rules = await getPoolTagRules();
  const matcher = compilePoolTagRules(rules);
  st.poolRules = { at: now, matcher };
  return matcher;
}

async function getTipAndBoundsCached(now: number, hasBlacklist: boolean): Promise<TemplateTipAndBounds> {
  const st = store();
  if (st.tip && now - st.tip.at <= TIP_TTL_MS) {
    if (!hasBlacklist || st.tip.value.tip_height !== null) return st.tip.value;
  }
  const value = await getTemplateTipAndBounds();
  if (!hasBlacklist || value.tip_height !== null) {
    st.tip = { at: now, value };
  }
  return value;
}

function isHourSettled(
  hourIdx: number,
  now: number,
  hasBlacklist: boolean,
  tipMs: number | null,
): boolean {
  const hourEndMs = (hourIdx + 1) * HOUR_MS;
  if (hourEndMs > now - SETTLED_MARGIN_MS) return false;
  if (hasBlacklist) {
    if (tipMs === null) return false;
    if (hourEndMs > tipMs - BLACKLIST_SETTLED_MARGIN_MS) return false;
  }
  return true;
}

function isHourFresh(entry: CachedHour | undefined, now: number): boolean {
  if (!entry) return false;
  if (entry.settled) return true;
  return now - entry.fetchedAt <= LIVE_HOUR_TTL_MS;
}

async function ensureHoursLoaded(
  hourIndices: readonly number[],
  matcher: readonly CompiledPoolTagRule[],
  blacklisted: readonly string[],
  tip: TemplateTipAndBounds,
  now: number,
  requestHours: Map<number, HourConnectionSample[]>,
): Promise<{ complete: boolean; loadError?: string }> {
  const st = store();
  const missingNow = () =>
    hourIndices.filter((h) => !requestHours.has(h) && !isHourFresh(st.hours.get(h), now));

  // Populate requestHours from any already-fresh cached hours (touching LRU order so they stay pinned)
  for (const h of hourIndices) {
    const hit = lruGet(st.hours, h);
    if (isHourFresh(hit, now) && hit) {
      requestHours.set(h, hit.samples);
    }
  }

  if (missingNow().length === 0) return { complete: true };

  // Respect short error backoff so failing DB queries aren't hammered on every poll
  if (st.lastBatchError && now - st.lastBatchError.at < ERROR_BACKOFF_MS && st.inflight === null) {
    return { complete: false, loadError: st.lastBatchError.message };
  }

  const recentCutoffHour = Math.floor((now - RECENT_UNCOMPRESSED_DAYS * DAY_MS) / HOUR_MS);
  const reqSet = new Set(hourIndices);
  let batchError: string | undefined;

  const prev = st.inflight ?? Promise.resolve();
  const work = prev.then(async () => {
    // Re-check backoff once queued work runs so a burst of concurrent requests doesn't immediately retry a failing DB.
    if (st.lastBatchError && Date.now() - st.lastBatchError.at < ERROR_BACKOFF_MS) {
      batchError = st.lastBatchError.message;
      return;
    }
    const todo = missingNow();
    if (todo.length === 0) return;
    const batches = batchMissingHours(todo, recentCutoffHour);
    for (const [lo, hi] of batches) {
      const stillNeeded: number[] = [];
      for (let h = lo; h <= hi; h++) {
        if (!isHourFresh(st.hours.get(h), Date.now())) stillNeeded.push(h);
      }
      if (stillNeeded.length === 0) continue;
      const bLo = stillNeeded[0];
      const bHi = stillNeeded[stillNeeded.length - 1];
      try {
        const loaded = await loadCoinbaseIdentityHours(
          bLo,
          bHi,
          matcher,
          blacklisted,
          tip.tip_height,
          tip.tip_ms,
          BATCH_TIMEOUT_MS,
        );
        const fetchedAt = Date.now();
        st.lastBatchError = null;
        for (const [h, samples] of loaded) {
          lruSet(st.hours, h, {
            fetchedAt,
            settled: isHourSettled(h, fetchedAt, blacklisted.length > 0, tip.tip_ms),
            samples,
          });
          if (reqSet.has(h)) requestHours.set(h, samples);
        }
        pruneHourCache(st.hours);
      } catch (err) {
        console.error(`Coinbase-identity batch ${bLo}-${bHi} failed:`, err);
        st.lastBatchError = { at: Date.now(), message: LOAD_ERROR_MESSAGE };
        batchError = LOAD_ERROR_MESSAGE;
        break;
      }
    }
  });

  const tracked = work.finally(() => {
    if (st.inflight === tracked) st.inflight = null;
  });
  st.inflight = tracked;

  let timer: ReturnType<typeof setTimeout> | null = null;
  await Promise.race([
    tracked,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, COLD_WAIT_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);

  // Pull any additional hours populated by an already-running chain into requestHours
  for (const h of hourIndices) {
    if (requestHours.has(h)) continue;
    const hit = lruGet(st.hours, h);
    if (hit) requestHours.set(h, hit.samples);
  }

  const remaining = hourIndices.filter((h) => !requestHours.has(h));
  if (remaining.length === 0) return { complete: true };
  const errMsg = batchError ?? (st.lastBatchError && Date.now() - st.lastBatchError.at < ERROR_BACKOFF_MS ? st.lastBatchError.message : undefined);
  return { complete: false, loadError: errMsg };
}

function parseIntParam(raw: string | null): number | null {
  if (raw === null || raw === "") return null;
  if (!/^\d+$/.test(raw)) return Number.NaN;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : Number.NaN;
}

export async function GET(request: Request) {
  if (!enableHistoricalData) {
    return NextResponse.json({ enabled: false });
  }

  const params = new URL(request.url).searchParams;
  const now = Date.now();

  const rawFrom = parseIntParam(params.get("from"));
  const rawTo = parseIntParam(params.get("to"));
  const rawBuckets = parseIntParam(params.get("buckets"));

  if (Number.isNaN(rawFrom) || Number.isNaN(rawTo) || Number.isNaN(rawBuckets)) {
    return NextResponse.json({ error: "from, to, and buckets must be non-negative integers" }, { status: 400 });
  }

  const toMs = rawTo ?? now;
  const fromMs = rawFrom ?? toMs - DEFAULT_WINDOW_DAYS * DAY_MS;
  const buckets = rawBuckets ?? DEFAULT_BUCKETS;

  if (toMs <= fromMs) {
    return NextResponse.json({ error: "to must be greater than from" }, { status: 400 });
  }
  const spanMs = toMs - fromMs;
  if (spanMs < MIN_SPAN_MS || spanMs > MAX_SPAN_MS) {
    return NextResponse.json(
      { error: `range span must be between ${MIN_SPAN_MS / 1000} s and ${MAX_SPAN_MS / DAY_MS} days` },
      { status: 400 },
    );
  }
  if (buckets < MIN_BUCKETS || buckets > MAX_BUCKETS) {
    return NextResponse.json(
      { error: `buckets must be between ${MIN_BUCKETS} and ${MAX_BUCKETS}` },
      { status: 400 },
    );
  }

  try {
    const blacklisted = blacklistedPoolNames();
    const [matcher, tip] = await Promise.all([
      getMatcher(now),
      getTipAndBoundsCached(now, blacklisted.length > 0),
    ]);

    // Clamp DB-queryable hours to stored history [earliest_ms, now] so pre-history or far-future windows never poll forever.
    const requestedFirstHour = Math.floor(fromMs / HOUR_MS);
    const requestedLastHour = Math.floor((toMs - 1) / HOUR_MS);
    const minAvailableHour = tip.earliest_ms !== null ? Math.floor(tip.earliest_ms / HOUR_MS) : requestedFirstHour;
    const maxAvailableHour = Math.floor(now / HOUR_MS);
    const effectiveFirstHour = Math.max(requestedFirstHour, minAvailableHour);
    const effectiveLastHour = Math.min(requestedLastHour, maxAvailableHour);

    const hourIndices: number[] = [];
    for (let h = effectiveFirstHour; h <= effectiveLastHour; h++) hourIndices.push(h);

    const samples: HourConnectionSample[] = [];
    let hoursLoaded = 0;
    let complete = true;
    let loadError: string | undefined;

    if (hourIndices.length > 0) {
      // Fail-closed blacklist mode when tip is unknown: bypass shared hour cache and read directly with tip = null.
      if (blacklisted.length > 0 && tip.tip_height === null) {
        const recentCutoffHour = Math.floor((now - RECENT_UNCOMPRESSED_DAYS * DAY_MS) / HOUR_MS);
        const batches = batchMissingHours(hourIndices, recentCutoffHour);
        for (const [lo, hi] of batches) {
          const map = await loadCoinbaseIdentityHours(lo, hi, matcher, blacklisted, null, null, BATCH_TIMEOUT_MS);
          for (const list of map.values()) {
            hoursLoaded++;
            for (const s of list) samples.push(s);
          }
        }
      } else {
        const requestHours = new Map<number, HourConnectionSample[]>();
        const result = await ensureHoursLoaded(hourIndices, matcher, blacklisted, tip, now, requestHours);
        complete = result.complete;
        loadError = result.loadError;
        for (const h of hourIndices) {
          const list = requestHours.get(h);
          if (list !== undefined) {
            hoursLoaded++;
            for (const s of list) samples.push(s);
          }
        }
      }
    }

    if (loadError && hoursLoaded === 0 && hourIndices.length > 0) {
      return NextResponse.json(
        { error: loadError },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }

    const body: CoinbaseIdentityResponse = assembleCoinbaseIdentity(samples, fromMs, toMs, buckets, {
      earliestMs: tip.earliest_ms,
      tipHeight: tip.tip_height,
      complete,
      hoursLoaded,
      hoursTotal: hourIndices.length,
      loadError,
      generatedAt: Date.now(),
    });

    return NextResponse.json(body, {
      headers: { "Cache-Control": body.complete && !body.load_error ? "public, max-age=60" : "no-store" },
    });
  } catch (error: unknown) {
    if (["42P01", "42883"].includes((error as { code?: string })?.code ?? "")) {
      return NextResponse.json({ error: "coinbase identity data not available yet" }, { status: 404 });
    }
    console.error("Error reading coinbase identity:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
  }
}
