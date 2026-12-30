import { NextResponse } from "next/server";
// Relative imports so the route can be unit-tested cleanly
import { enableHistoricalData } from "../../../lib/db/blocks";
import { getVersionBitsRows } from "../../../lib/db/version-bits";
import {
  DEFAULT_VERSION_BITS_RANGE,
  VERSION_BITS_RANGES,
  deriveVersionBits,
  isVersionBitsRange,
  type VersionBitsRange,
  type VersionBitsResponse,
} from "../../../lib/versionBits";

export const dynamic = "force-dynamic";

/**
 * Rolled BIP320 version-bit classes per pool per 2,016-block difficulty epoch, for the /v/version-bits visual
 * (lib/versionBits.ts; docs/methodology.md, "Rolled version-bit classes"):
 *
 *   GET /api/version-bits[?range=6e|26e|all]
 *       { range, tip_height, from_height, to_height, total_blocks, missing_version, unidentified_blocks,
 *         counts: { boundary, top4, single_low, other },
 *         epochs: [{ epoch, first_height, last_height, min_height, max_height, first_time_ms, last_time_ms,
 *                    blocks, complete, missing_version, counts, pools: [{ pool, blocks, missing_version, counts }] }],
 *         generated_at (ms) }
 *       404 when no blocks are stored yet, or when historical data is disabled.
 *
 * Active-chain mined blocks only (history, never live work), so excluded pools count like any other pool
 * (docs/methodology.md, "Pools excluded from the live site"). Cached per range with single-flight
 * stale-while-revalidate (5 minutes).
 */
const CACHE_MS = 5 * 60_000;

interface Entry {
  at: number;
  promise: Promise<VersionBitsResponse | null>;
  settled: VersionBitsResponse | null;
}

const store = globalThis as unknown as { __versionBits?: Map<VersionBitsRange, Entry | null> };
const cache = (store.__versionBits ??= new Map());

function refresh(range: VersionBitsRange, now: number): Entry {
  const previous = cache.get(range)?.settled ?? null;
  const promise = getVersionBitsRows().then((rows) => deriveVersionBits(rows, range, Date.now()));
  const entry: Entry = { at: now, settled: previous, promise };
  cache.set(range, entry);
  promise.then(
    (result) => {
      if (cache.get(range) === entry) entry.settled = result;
    },
    () => {
      if (cache.get(range) === entry) {
        cache.set(range, previous ? { at: 0, promise: Promise.resolve(previous), settled: previous } : null);
      }
    },
  );
  return entry;
}

export async function GET(request: Request) {
  if (!enableHistoricalData) return NextResponse.json({ error: "historical data is disabled" }, { status: 404 });
  const rawRange = new URL(request.url).searchParams.get("range") ?? DEFAULT_VERSION_BITS_RANGE;
  if (!isVersionBitsRange(rawRange)) {
    return NextResponse.json({ error: `range must be one of ${VERSION_BITS_RANGES.join(", ")}` }, { status: 400 });
  }
  try {
    const now = Date.now();
    const current = cache.get(rawRange);
    const entry = !current || now - current.at > CACHE_MS ? refresh(rawRange, now) : current;
    const body = entry.settled ?? (await entry.promise);
    if (!body || body.epochs.length === 0) {
      return NextResponse.json({ error: "no blocks stored yet" }, { status: 404 });
    }
    return NextResponse.json(body, { headers: { "Cache-Control": "public, max-age=60" } });
  } catch (error: unknown) {
    // Table/column not created yet: treat as no blocks stored yet
    if (["42P01", "42703"].includes((error as { code?: string })?.code ?? "")) {
      return NextResponse.json({ error: "no blocks stored yet" }, { status: 404 });
    }
    console.error("Error reading version-bit classes:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
  }
}
