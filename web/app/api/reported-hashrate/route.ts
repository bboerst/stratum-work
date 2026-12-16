import { NextResponse } from "next/server";
// Relative imports, like the other routes, so it can be unit-tested
import { enableHistoricalData } from "../../../lib/db/blocks";
import { getReportedHashrate } from "../../../lib/db/reported-hashrate";
import { feedSeries, feedUrls, type ReportedHashrate } from "../../../lib/reportedHashrate";
import { blacklistedPoolNames } from "../../../lib/poolBlacklist";

export const dynamic = "force-dynamic";

/**
 * Hashrate as each pool reports it, for the live table's optional column on the redesign's Home (#478;
 * lib/reportedHashrate.ts; docs/methodology.md, "Reported hashrate"):
 *
 *   GET /api/reported-hashrate
 *       { to (unix s), feeds: { [feed]: EH/s per 3 hours, 56 points, oldest first }, generated_at (ms) }
 *       ({ enabled: false } with historical data disabled)
 *
 * A claim each pool makes about itself (a third-party statistics site), never a measurement of ours. The table is
 * written once a day, so the answer is computed once per CACHE_MS per process, served stale while a refresh runs.
 * Excluded feeds are left out.
 */
const CACHE_MS = 60 * 60_000;

type Body = ReportedHashrate & { generated_at: number };
interface Entry { at: number; promise: Promise<Body>; settled: Body | null }
const store = globalThis as { __reportedHashrate?: { current: Entry | null } };
const cache = (store.__reportedHashrate ??= { current: null });

function refresh(now: number): Entry {
  const previous = cache.current?.settled ?? null;
  const entry: Entry = {
    at: now, settled: previous,
    promise: getReportedHashrate(feedUrls()).then(rows => ({ ...feedSeries(rows, new Set(blacklistedPoolNames())), generated_at: Date.now() })),
  };
  entry.promise.then(r => { entry.settled = r; }, () => { if (cache.current === entry) cache.current = previous ? { at: 0, promise: Promise.resolve(previous), settled: previous } : null; });
  cache.current = entry;
  return entry;
}

export async function GET() {
  if (!enableHistoricalData) return NextResponse.json({ enabled: false });
  try {
    const now = Date.now();
    const entry = !cache.current || now - cache.current.at > CACHE_MS ? refresh(now) : cache.current;
    const body = entry.settled ?? await entry.promise;
    return NextResponse.json(body, { headers: { "Cache-Control": "public, max-age=600" } });
  } catch (error: unknown) {
    // the table isn't there (the web deployed before the migration): nothing reported
    if ((error as { code?: string })?.code === "42P01") return NextResponse.json({ to: null, feeds: {} });
    console.error("Error reading reported hashrate:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
  }
}
