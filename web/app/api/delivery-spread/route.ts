import { NextResponse } from "next/server";
// Relative imports so the route can be unit-tested (lib/__tests__/deliverySpreadRoute.test.ts)
import { enableHistoricalData } from "../../../lib/db/blocks";
import { getBestTipHeight } from "../../../lib/db/unknown-parents";
import { CHUNK_HEIGHTS, CHUNK_TIMEOUT_MS, loadDeliverySpreadChunk } from "../../../lib/db/delivery-spread";
import {
  DEFAULT_DELIVERY_SPREAD_WINDOW,
  DELIVERY_SPREAD_WINDOWS,
  aggregateDeliverySpread,
  chunkHeights,
  type DeliverySpreadResponse,
  type DeliverySpreadWindow,
  type HeightDeliveryData,
} from "../../../lib/deliverySpread";

export const dynamic = "force-dynamic";

/**
 * Per-connection delivery spread of each pool's first new-block work (`clean_jobs = true`) over the last `n` Bitcoin
 * heights (lib/deliverySpread.ts; docs/methodology.md, "Delivery spread"):
 *
 *   GET /api/delivery-spread[?n=24|72|144]
 *
 * Reads only mined Bitcoin heights <= active-chain tip (`blocks_best`): history, never live work, so every feed is
 * included at heights <= tip (and fails closed with an empty payload when the tip is unknown). VPN connections
 * (`sources.kind = 'vpn'`) never enter timing and are reported as excluded coverage counts.
 *
 * Caching & DB protection:
 * - Per-height records are cached in memory (capped at MAX_CACHED_HEIGHTS = 200). Closed heights (`final = true`) are
 *   immutable and reused across window switches (24 -> 72 -> 144); recently mined heights whose 2 h receive window is
 *   still open refresh after OPEN_HEIGHT_TTL_MS (60 s).
 * - Missing or expired heights load in bounded <= 24-height chunks, newest-first, serialized through a single-flight
 *   chain so at most one DB connection runs per process at any instant.
 * - Cold requests wait up to COLD_WAIT_MS before returning loaded heights so far (`complete: false`, `no-store`) while
 *   the background single-flight chain finishes warming older chunks.
 * - Complete summaries use stale-while-revalidate (SUMMARY_MS = 60 s).
 */
const SUMMARY_MS = 60_000;
const OPEN_HEIGHT_TTL_MS = 60_000;
const COLD_WAIT_MS = 4_500;
const MAX_CACHED_HEIGHTS = 200;

interface SwrEntry<T> {
  at: number;
  promise: Promise<T>;
  settled: T | null;
}

interface CachedHeight {
  fetched_at: number;
  data: HeightDeliveryData;
}

interface Store {
  summaries: Map<DeliverySpreadWindow, SwrEntry<DeliverySpreadResponse>>;
  heights: Map<number, CachedHeight>;
  inflight: Promise<void> | null;
}

const g = globalThis as unknown as { __deliverySpread?: Store };
function store(): Store {
  return (g.__deliverySpread ??= {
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

function isFresh(cache: Map<number, CachedHeight>, height: number, now: number): boolean {
  const hit = cache.get(height);
  if (!hit) return false;
  return hit.data.final || now - hit.fetched_at <= OPEN_HEIGHT_TTL_MS;
}

async function ensureHeightsLoaded(targetHeights: readonly number[], tip: number): Promise<boolean> {
  const st = store();
  const missingNow = () => {
    const now = Date.now();
    return targetHeights.filter((h) => !isFresh(st.heights, h, now));
  };
  if (missingNow().length === 0) return true;

  let schemaError: unknown = null;
  const prev = st.inflight ?? Promise.resolve();
  const work = prev.then(async () => {
    const todo = missingNow();
    if (todo.length === 0) return;
    const chunks = chunkHeights(todo, CHUNK_HEIGHTS);
    for (const [cFrom, cTo] of chunks) {
      const now = Date.now();
      const stillNeeded = [];
      for (let h = cFrom; h <= cTo; h++) {
        if (!isFresh(st.heights, h, now)) stillNeeded.push(h);
      }
      if (stillNeeded.length === 0) continue;
      try {
        const rows = await loadDeliverySpreadChunk(cFrom, cTo, tip, CHUNK_TIMEOUT_MS);
        const fetchedAt = Date.now();
        for (const r of rows) {
          st.heights.set(r.height, { fetched_at: fetchedAt, data: r });
        }
        pruneHeightCache(st.heights);
      } catch (err) {
        if (["42P01", "42883"].includes((err as { code?: string })?.code ?? "")) {
          schemaError = err;
          break;
        }
        console.error(`Delivery-spread chunk ${cFrom}-${cTo} failed:`, err);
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

  if (schemaError) throw schemaError;
  return missingNow().length === 0;
}

function emptyResponse(window: DeliverySpreadWindow, tip: number | null): DeliverySpreadResponse {
  return aggregateDeliverySpread([], window, tip, null, null, true);
}

async function summary(window: DeliverySpreadWindow): Promise<DeliverySpreadResponse> {
  const tip = await getBestTipHeight();
  // Fail closed when tip is unknown (empty database): never query templates without a known tip.
  if (tip === null) return emptyResponse(window, null);

  const toHeight = tip;
  const fromHeight = Math.max(0, toHeight - window + 1);
  const targetHeights = Array.from({ length: toHeight - fromHeight + 1 }, (_, i) => fromHeight + i);
  const complete = await ensureHeightsLoaded(targetHeights, tip);

  const st = store();
  const loaded: HeightDeliveryData[] = [];
  for (const h of targetHeights) {
    const hit = st.heights.get(h);
    if (hit) loaded.push(hit.data);
  }

  return aggregateDeliverySpread(loaded, window, tip, fromHeight, toHeight, complete);
}

export async function GET(request: Request) {
  if (!enableHistoricalData) return NextResponse.json({ enabled: false, supported: false });
  const rawN = new URL(request.url).searchParams.get("n");
  let window: DeliverySpreadWindow = DEFAULT_DELIVERY_SPREAD_WINDOW;
  if (rawN !== null) {
    const parsed = Number(rawN);
    if (!/^\d+$/.test(rawN) || !DELIVERY_SPREAD_WINDOWS.includes(parsed as DeliverySpreadWindow)) {
      return NextResponse.json(
        { error: `n must be one of ${DELIVERY_SPREAD_WINDOWS.join(", ")}` },
        { status: 400 },
      );
    }
    window = parsed as DeliverySpreadWindow;
  }

  try {
    const body = await swr(store().summaries, window, SUMMARY_MS, () => summary(window), (v) => v.complete);
    return NextResponse.json(body, {
      headers: { "Cache-Control": body.complete ? "public, max-age=60" : "no-store" },
    });
  } catch (error: unknown) {
    if (["42P01", "42883"].includes((error as { code?: string })?.code ?? "")) {
      return NextResponse.json(emptyResponse(window, null), { headers: { "Cache-Control": "no-store" } });
    }
    console.error("Error reading delivery spread:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
  }
}
