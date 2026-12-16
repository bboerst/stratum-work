import { NextResponse } from "next/server";
// Relative imports, like the other routes, so it can be unit-tested
import { enableHistoricalData } from "../../../lib/db/blocks";
import { getConnectionsInputs } from "../../../lib/db/connections";
import { deriveConnections, WINDOWS, type Connections } from "../../../lib/connections";

export const dynamic = "force-dynamic";

/**
 * Each collector feed's TCP connection to its pool, for the /v/connections visual (lib/connections.ts;
 * docs/methodology.md, "Connections"):
 *
 *   GET /api/connections[?n=144|1008]
 *       { from_height, to_height, not_measured, generated_at (ms),
 *         feeds: [{ pool, site, replica, connections, addresses, address_group, shared_with, owner: { asn, as_name,
 *                   provider, region, service }, peer_wscale, options, snd_mss, pmtu, rtt_ms_p50, rtt_ms_min,
 *                   rttvar_ms_p50, connect_ms_p50, segs_out, segs_in, retrans, rto, reord_seen, dsack_dups,
 *                   ends: { eof, reset, timeout, no_response, shutdown, other } }] }
 *       404 while nothing is recorded, or with historical data disabled.
 *
 * Never an address, port, host name or raw error: the database function returns none. Computed once per CACHE_MS per
 * window per process (snapshots come every 30 minutes), served stale while a refresh runs.
 */
const CACHE_MS = 5 * 60_000;

type Body = Connections & { generated_at: number };
interface Entry { at: number; promise: Promise<Body | null>; settled: Body | null }
const store = globalThis as { __connections?: Map<number, Entry | null> };
const cache = (store.__connections ??= new Map());

function refresh(n: number, now: number): Entry {
  const previous = cache.get(n)?.settled ?? null;
  const entry: Entry = {
    at: now, settled: previous,
    promise: getConnectionsInputs(n).then(i => i ? { ...deriveConnections(i), generated_at: Date.now() } : null),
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
    if (!body || body.feeds.length === 0) return NextResponse.json({ error: "no connections recorded yet" }, { status: 404 });
    return NextResponse.json(body, { headers: { "Cache-Control": "public, max-age=60" } });
  } catch (error: unknown) {
    // the function isn't there yet (the web deployed before the migration): nothing recorded
    if (["42P01", "42883"].includes((error as { code?: string })?.code ?? "")) {
      return NextResponse.json({ error: "no connections recorded yet" }, { status: 404 });
    }
    console.error("Error reading connections:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
  }
}
