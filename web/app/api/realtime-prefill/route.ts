import { NextRequest, NextResponse } from "next/server";
// Relative imports so the route can be unit-tested (lib/__tests__/realtimePrefillRoute.test.ts)
import { enableHistoricalData, getHighestBlock } from "../../../lib/db/blocks";
import { fetchMiningNotifyAtHeights } from "../../../lib/db/mining-notify";
import { maskTemplates } from "../../../lib/connectionMask";
import { isPoolBlacklisted } from "../../../lib/poolBlacklist";
import { prefillHeights, selectPrefillTemplates } from "../../../lib/prefill";
import { distinctConnections, REPLAY_MS } from "../../../lib/connectionPrefill";
import { getConnectionKeyRows, getConnectionTemplates } from "../../../lib/db/connection-prefill";
import { connectionLabel } from "../../../lib/parentKind";

export const dynamic = "force-dynamic";

/**
 * Recent templates for the realtime visuals (#130), in one request: the Bitcoin tip from `blocks` (never the max
 * template height, see CLAUDE.md "Data gotchas") and the templates at tip + 1 and the two heights before it,
 * trimmed by selectPrefillTemplates. Every visitor asks for the same thing, so the response is shared for a few
 * seconds: that bounds database reads to one pre-fill per CACHE_MS however many people open the page.
 *
 * `?connections=all` (#321) adds what the live stream's `?connections=all` would have said about the pools' other
 * connections (lib/connectionPrefill.ts): `connections`, each connection whose latest work matches no other
 * connection's, with its letter, how long ago the stream would have sent it (`age_ms`) and its template; and `letters`,
 * the letter of every connection with recent templates. Cached separately; without the parameter the response is as
 * before.
 */
const CACHE_MS = 5_000;

interface PrefillResponse {
  enabled: boolean;
  tip: { height: number; timestamp: number } | null;
  heights: number[];
  templates: unknown[];
  connections?: { connection: string; age_ms: number; template: unknown }[];
  letters?: { pool_name: string; site: string; replica: string; connection: string }[];
}

const cached = new Map<string, { at: number; promise: Promise<PrefillResponse> }>();

async function buildPrefill(nowMs: number, allConnections: boolean): Promise<PrefillResponse> {
  const empty = allConnections ? { connections: [], letters: [] } : {};
  if (!enableHistoricalData) return { enabled: false, tip: null, heights: [], templates: [], ...empty };

  const highest = await getHighestBlock();
  if (!highest) return { enabled: true, tip: null, heights: [], templates: [], ...empty };

  const tip = { height: Number(highest.height), timestamp: Number(highest.timestamp) };
  const heights = prefillHeights(tip);
  // One statement over the heights: one snapshot (lib/templateBuffer.ts treats a read as a connection's every row).
  const records = await fetchMiningNotifyAtHeights(Math.min(...heights), Math.max(...heights));
  const templates = selectPrefillTemplates(records, { nowMs, isBlacklisted: isPoolBlacklisted });
  // extranonce1 identifies the collector's connection: served masked (#105).
  const body: PrefillResponse = { enabled: true, tip, heights, templates: maskTemplates(templates) };
  if (!allConnections) return body;

  try {
    return { ...body, ...await connectionState(heights) };
  } catch (err) {
    // The extra rows are an addition: without them the realtime views still start as before. Absent (not empty), so
    // the browser keeps the rows it has instead of reading "none".
    console.error("Error building the pre-fill's connection state:", err instanceof Error ? err.message : err);
    return body;
  }
}

async function connectionState(heights: number[]): Promise<Pick<PrefillResponse, 'connections' | 'letters'>> {
  // Its own moment: the read above can take a while.
  const at = Date.now();
  const keyRows = await getConnectionKeyRows(Math.min(...heights), Math.max(...heights), at - REPLAY_MS);
  const distinct = distinctConnections(keyRows, at, { windowStartMs: at - REPLAY_MS });
  const full = await getConnectionTemplates(distinct.map(d => d.row));
  const letters = new Map<string, { pool_name: string; site: string; replica: string; connection: string }>();
  for (const r of keyRows) {
    if (isPoolBlacklisted(r.name)) continue;
    letters.set(JSON.stringify([r.name, r.site, r.replica]),
      { pool_name: r.name, site: r.site, replica: r.replica, connection: connectionLabel(r.conn) });
  }
  const connections: NonNullable<PrefillResponse['connections']> = [];
  for (const d of distinct) {
    if (isPoolBlacklisted(d.row.name)) continue;
    // the row itself: same connection, same receive time (µs)
    const t = full.find(x => x.source_id === d.row.source_id && typeof x.received_timestamp === 'string'
      && BigInt(`0x${x.received_timestamp}`) / BigInt(1000) === BigInt(d.row.received_us));
    if (!t) continue;
    connections.push({ connection: connectionLabel(d.row.conn), age_ms: Math.round(d.ageMs), template: t });
  }
  return { connections: maskTemplates(connections.map(c => c.template)).map((template, i) =>
    ({ ...connections[i], template })), letters: [...letters.values()] };
}

export async function GET(request?: NextRequest) {
  const now = Date.now();
  const allConnections = request?.nextUrl.searchParams.get('connections') === 'all';
  const mode = allConnections ? 'all' : 'default';
  let slot = cached.get(mode);
  if (!slot || now - slot.at > CACHE_MS) {
    const promise = buildPrefill(now, allConnections);
    slot = { at: now, promise };
    cached.set(mode, slot);
    // Don't keep serving a failure for the whole cache period.
    promise.catch(() => {
      if (cached.get(mode)?.promise === promise) cached.delete(mode);
    });
  }

  try {
    const body = await slot.promise;
    return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
  } catch (error: unknown) {
    console.error("Error building realtime pre-fill:", error);
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  }
}
