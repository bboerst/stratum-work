import { NextResponse } from "next/server";
// Relative imports so the route can be unit-tested (lib/__tests__/templateTopRoute.test.ts)
import { enableHistoricalData } from "../../../lib/db/blocks";
import { getBestTipHeight } from "../../../lib/db/unknown-parents";
import {
  CHUNK_HEIGHTS,
  CHUNK_TIMEOUT_MS,
  getDecodeBounds,
  getDecodedHeights,
  loadTemplateTopChunk,
} from "../../../lib/db/template-top";
import {
  ABOVE_REF_RATIO,
  BELOW_REF_RATIO,
  DEFAULT_TEMPLATE_TOP_RANGE,
  DIP_RATIO,
  TEMPLATE_TOP_RANGES,
  aggregateTemplateTop,
  chunkHeights,
  type DecodedHeightEntry,
  type HeightTemplateTop,
  type TemplateTopRange,
  type TemplateTopResponse,
} from "../../../lib/templateTop";

export const dynamic = "force-dynamic";

/**
 * Per-pool template-top fee rates at positions 1–15 vs our node's mempool (#334).
 *
 *   GET /api/template-top[?range=36|144|504]
 *
 * Reads only closed heights stored in `template_decode_heights` (clamped <= active-chain tip): history, never live
 * work, so every feed is included like on /api/fee-revenue, /api/connections, and /api/off-mempool.
 *
 * Caching & pool protection:
 * - Closed decoded heights are cached per height together with `template_decode_heights.decoded_at`, so a height is
 *   reused while unchanged and invalidated automatically if it is re-decoded (capped at MAX_CACHED_HEIGHTS = 600).
 * - Missing or invalidated heights are loaded in bounded <= 24-height chunks, newest-first, serialized through a
 *   single-flight chain so at most one DB connection is used at any instant.
 * - Cold HTTP requests wait up to COLD_WAIT_MS before returning what is loaded so far (`complete: false`,
 *   `Cache-Control: no-store`), letting the single-flight chain finish warming older chunks in the background.
 * - Complete summaries use true single-flight stale-while-revalidate (SUMMARY_MS = 60 s).
 */
const SUMMARY_MS = 60_000;
const COLD_WAIT_MS = 4_500;
const MAX_CACHED_HEIGHTS = 600;

interface SwrEntry<T> {
  at: number;
  promise: Promise<T>;
  settled: T | null;
}

interface CachedHeight {
  decoded_at_ms: number;
  data: HeightTemplateTop;
}

interface Store {
  summaries: Map<TemplateTopRange, SwrEntry<TemplateTopResponse>>;
  /** Per-height summaries keyed by height, invalidated automatically if `decoded_at_ms` changes. */
  heights: Map<number, CachedHeight>;
  /** Single-flight chain serializing chunk DB loads across all ranges and concurrent requests. */
  inflight: Promise<void> | null;
}

const g = globalThis as unknown as { __templateTop?: Store };
function store(): Store {
  return (g.__templateTop ??= {
    summaries: new Map(),
    heights: new Map(),
    inflight: null,
  });
}

function swr<K, T>(
  map: Map<K, SwrEntry<T>>,
  key: K,
  ttl: number,
  read: () => Promise<T>,
  shouldCache: (v: T) => boolean = () => true,
): Promise<T> {
  const now = Date.now();
  const current = map.get(key);
  if (current && now - current.at <= ttl) {
    return current.settled !== null ? Promise.resolve(current.settled) : current.promise;
  }
  const previous = current?.settled ?? null;
  const promise = Promise.resolve().then(read);
  const entry: SwrEntry<T> = { at: now, settled: previous, promise };
  map.set(key, entry);
  promise.then(
    (value) => {
      if (map.get(key) !== entry) return;
      if (shouldCache(value)) {
        entry.settled = value;
      } else if (previous !== null) {
        map.set(key, { at: 0, promise: Promise.resolve(previous), settled: previous });
      } else {
        map.delete(key);
      }
    },
    () => {
      if (map.get(key) === entry) {
        if (previous !== null) map.set(key, { at: 0, promise: Promise.resolve(previous), settled: previous });
        else map.delete(key);
      }
    },
  );
  return previous !== null ? Promise.resolve(previous) : entry.promise;
}

function pruneHeightCache(cache: Map<number, CachedHeight>) {
  if (cache.size <= MAX_CACHED_HEIGHTS) return;
  const sorted = [...cache.keys()].sort((a, b) => a - b);
  const drop = cache.size - MAX_CACHED_HEIGHTS;
  for (let i = 0; i < drop; i++) cache.delete(sorted[i]);
}

function isFresh(cache: Map<number, CachedHeight>, entry: DecodedHeightEntry): boolean {
  const hit = cache.get(entry.height);
  return hit !== undefined && hit.decoded_at_ms === entry.decoded_at_ms;
}

async function ensureHeightsLoaded(decodedEntries: readonly DecodedHeightEntry[]): Promise<boolean> {
  const st = store();
  const decodedAtByHeight = new Map(decodedEntries.map((e) => [e.height, e.decoded_at_ms]));
  const missingNow = () => decodedEntries.filter((e) => !isFresh(st.heights, e)).map((e) => e.height);
  if (missingNow().length === 0) return true;

  let loadError = false;
  const prev = st.inflight ?? Promise.resolve();
  const work = prev.then(async () => {
    const todo = missingNow();
    if (todo.length === 0) return;
    const chunks = chunkHeights(todo, CHUNK_HEIGHTS);
    const todoSet = new Set(todo);
    for (const [cFrom, cTo] of chunks) {
      const inChunk = decodedEntries
        .filter((e) => e.height >= cFrom && e.height <= cTo && todoSet.has(e.height) && !isFresh(st.heights, e))
        .map((e) => e.height);
      if (inChunk.length === 0) continue;
      try {
        const rows = await loadTemplateTopChunk(cFrom, cTo, inChunk, CHUNK_TIMEOUT_MS);
        for (const r of rows) {
          st.heights.set(r.height, { decoded_at_ms: decodedAtByHeight.get(r.height) ?? 0, data: r });
        }
        pruneHeightCache(st.heights);
      } catch (err) {
        loadError = true;
        console.error(`Template-top chunk ${cFrom}-${cTo} failed:`, err);
        break;
      }
    }
  });

  const tracked = work.finally(() => {
    if (st.inflight === tracked) st.inflight = null;
  });
  st.inflight = tracked;

  let timer: ReturnType<typeof setTimeout> | null = null;
  const timedOut = await Promise.race([
    tracked.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), COLD_WAIT_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);

  return !timedOut && !loadError && missingNow().length === 0;
}

function emptyResponse(
  range: TemplateTopRange,
  tip: number | null,
  minH: number | null,
  maxH: number | null,
): TemplateTopResponse {
  return {
    enabled: true,
    supported: true,
    range,
    tip_height: tip,
    decode_min_height: minH,
    decode_max_height: maxH,
    from_height: null,
    to_height: null,
    complete: true,
    below_ref_ratio: BELOW_REF_RATIO,
    above_ref_ratio: ABOVE_REF_RATIO,
    dip_ratio: DIP_RATIO,
    generated_at: Date.now(),
    node_ref: {
      1: { heights: 0, p25: null, p50: null, p75: null },
      3: { heights: 0, p25: null, p50: null, p75: null },
      7: { heights: 0, p25: null, p50: null, p75: null },
      15: { heights: 0, p25: null, p50: null, p75: null },
    },
    feeds: [],
    heights: [],
    undecoded_heights: [],
    totals: {
      heights_in_window: 0,
      heights_decoded: 0,
      heights_loaded: 0,
      sets: 0,
      pos1_not_in_mempool: 0,
      verified: { 1: 0, 3: 0, 7: 0, 15: 0 },
    },
  };
}

async function summary(range: TemplateTopRange): Promise<TemplateTopResponse> {
  const tip = await getBestTipHeight();
  let bounds: { min_height: number | null; max_height: number | null };
  try {
    bounds = await getDecodeBounds();
  } catch (error: unknown) {
    // Migration pending: template_decode_heights table not created yet
    if ((error as { code?: string })?.code === "42P01") {
      return emptyResponse(range, tip, null, null);
    }
    throw error;
  }
  if (tip === null || bounds.max_height === null) {
    return emptyResponse(range, tip, bounds.min_height, bounds.max_height);
  }
  // Clamp strictly <= active-chain tip (closed heights only).
  const toHeight = Math.min(bounds.max_height, tip);
  const minBound = bounds.min_height ?? 0;
  if (toHeight < minBound) {
    return emptyResponse(range, tip, bounds.min_height, bounds.max_height);
  }
  const fromHeight = Math.max(minBound, toHeight - range + 1);
  const decodedEntries = await getDecodedHeights(fromHeight, toHeight);
  const complete = await ensureHeightsLoaded(decodedEntries);

  const st = store();
  const loaded: HeightTemplateTop[] = [];
  for (const e of decodedEntries) {
    const item = st.heights.get(e.height);
    if (item && item.decoded_at_ms === e.decoded_at_ms) loaded.push(item.data);
  }
  const agg = aggregateTemplateTop(
    loaded,
    decodedEntries.map((e) => e.height),
    fromHeight,
    toHeight,
  );

  return {
    enabled: true,
    supported: true,
    range,
    tip_height: tip,
    decode_min_height: bounds.min_height,
    decode_max_height: bounds.max_height,
    from_height: fromHeight,
    to_height: toHeight,
    complete,
    below_ref_ratio: BELOW_REF_RATIO,
    above_ref_ratio: ABOVE_REF_RATIO,
    dip_ratio: DIP_RATIO,
    generated_at: Date.now(),
    ...agg,
  };
}

export async function GET(request: Request) {
  if (!enableHistoricalData) return NextResponse.json({ enabled: false, supported: false });
  const params = new URL(request.url).searchParams;
  const rawRange = params.get("range");
  let range: TemplateTopRange = DEFAULT_TEMPLATE_TOP_RANGE;
  if (rawRange !== null) {
    const parsed = Number(rawRange);
    if (!/^\d+$/.test(rawRange) || !TEMPLATE_TOP_RANGES.includes(parsed as TemplateTopRange)) {
      return NextResponse.json(
        { error: `range must be one of ${TEMPLATE_TOP_RANGES.join(", ")}` },
        { status: 400 },
      );
    }
    range = parsed as TemplateTopRange;
  }
  try {
    const body = await swr(store().summaries, range, SUMMARY_MS, () => summary(range), (v) => v.complete);
    return NextResponse.json(body, {
      headers: { "Cache-Control": body.complete ? "public, max-age=60" : "no-store" },
    });
  } catch (error: unknown) {
    console.error("Error reading template-top data:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
  }
}
