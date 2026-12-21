import { NextResponse } from "next/server";
// Relative imports, like the other routes, so it can be unit-tested
import { enableHistoricalData } from "../../../lib/db/blocks";
import { getFeeRevenueInputs } from "../../../lib/db/fee-revenue";
import { deriveFeeRevenue, WINDOWS, type FeeRevenue } from "../../../lib/feeRevenue";

export const dynamic = "force-dynamic";

/**
 * Fee revenue per template provider, for the /v/fee-revenue visual (lib/feeRevenue.ts; docs/methodology.md, "Fee
 * revenue"):
 *
 *   GET /api/fee-revenue[?n=144|2016]
 *       { from_height, to_height, blocks, heights_compared, heights_skipped, median_fees_sats, ungrouped,
 *         providers: [{ name, feeds, pools, n, median_pct, p10_pct, p90_pct, median_sats, points? }], generated_at (ms) }
 *       points (per block: height, delta_sats, delta_pct, age_ms) only for n = 144. 404 while nothing is counted, or
 *       with historical data disabled.
 *
 * Per block: each provider's latest template before the block arrived, against the median provider's. Computed once
 * per CACHE_MS per window per process, served stale while a refresh runs.
 */
const CACHE_MS = 5 * 60_000;

type Body = FeeRevenue & { generated_at: number };
interface Entry { at: number; promise: Promise<Body | null>; settled: Body | null }
const store = globalThis as { __feeRevenue?: Map<number, Entry | null> };
const cache = (store.__feeRevenue ??= new Map());

function refresh(n: number, now: number): Entry {
  const previous = cache.get(n)?.settled ?? null;
  const entry: Entry = {
    at: now, settled: previous,
    promise: getFeeRevenueInputs(n).then(i => i ? { ...deriveFeeRevenue(i), generated_at: Date.now() } : null),
  };
  entry.promise.then(r => { entry.settled = r; }, () => {
    if (cache.get(n) === entry) cache.set(n, previous ? { at: 0, promise: Promise.resolve(previous), settled: previous } : null);
  });
  cache.set(n, entry);
  return entry;
}

export async function GET(request: Request) {
  if (!enableHistoricalData) return NextResponse.json({ error: "historical data is disabled" }, { status: 404 });
  const n = Number(new URL(request.url).searchParams.get("n") ?? WINDOWS[0]);
  if (!(WINDOWS as readonly number[]).includes(n)) {
    return NextResponse.json({ error: `n must be one of ${WINDOWS.join(", ")}` }, { status: 400 });
  }
  try {
    const now = Date.now();
    const current = cache.get(n);
    const entry = !current || now - current.at > CACHE_MS ? refresh(n, now) : current;
    const body = entry.settled ?? await entry.promise;
    if (!body || body.providers.length === 0) return NextResponse.json({ error: "no values counted yet" }, { status: 404 });
    return NextResponse.json(body, { headers: { "Cache-Control": "public, max-age=60" } });
  } catch (error: unknown) {
    // the column isn't there yet (the web deployed before the migration): nothing counted
    if (["42P01", "42703"].includes((error as { code?: string })?.code ?? "")) {
      return NextResponse.json({ error: "no values counted yet" }, { status: 404 });
    }
    console.error("Error reading fee revenue:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
  }
}
