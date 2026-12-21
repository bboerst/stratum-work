import { NextResponse } from "next/server";
// Relative imports, like the other routes, so it can be unit-tested
import { enableHistoricalData, getHighestBlock } from "../../../lib/db/blocks";
import { getHeightDigest, requestedHeight } from "../../../lib/heightDigest";
import { limitPastHeight } from "../../../lib/heightRateLimit";

export const dynamic = "force-dynamic";

/**
 * One block height in a few KB, for AI agents and scripts (lib/heightDigest.ts; the same as text: /llms/height/<h>):
 *
 *   GET /api/height-digest?height=<h | last>
 *       { height, tip_height, generated_at (ms), state (mined / being_mined / above_tip), final,
 *         previous_block_seen_ms, first_template_ms (when the zero of the feeds' first_ms was received), duration_ms,
 *         block: the active chain's block (hash, pool and how it was identified, arrival, transactions, size, weight,
 *                findings, match: which feeds' templates carried exactly its transaction set, else the closest) | null,
 *         feeds: per feed, for the templates received inside the height's window, on every connection (connections,
 *                templates, sets, empty_templates, empty_ms, first_ms, reliable, parents, per-minute rates, and
 *                `base`: its medians over the heights before),
 *         absent_feeds, parents (the blocks built on, by kind), pairs (feeds that received identical transaction
 *         sets, with how often they did before), forks (the Forks summary's episodes at this height),
 *         baseline (the same numbers over the 20 heights before), departures (what lies outside them: MODELLED, the
 *         rules are in lib/heightDigest.ts), links (the site's pages, as paths) }
 *
 * No template is served: counts and times only, so no extranonce, job id or coinbase. A pool excluded from the live
 * site (POOL_BLACKLIST) has its feed included at a height at or below our tip, like the other analysis routes, and
 * left out of a height above it. Past heights count against the per-client budget (HEIGHT_RATE_LIMIT) like the other
 * per-height routes. A height whose receive window has closed is kept 5 minutes (its block's merkle path and fork
 * episodes can still be filled in), any other 15 seconds; the counts behind a closed height are read once per process.
 */
export async function GET(request: Request) {
  if (!enableHistoricalData) return NextResponse.json({ enabled: false });
  try {
    const height = await requestedHeight(new URL(request.url).searchParams.get("height"));
    if (height === "invalid") return NextResponse.json({ error: 'height must be a positive integer, or "last"' }, { status: 400 });
    if (height === "no-tip") return NextResponse.json({ error: "No block is stored yet" }, { status: 404 });
    // Past heights per client (HEIGHT_RATE_LIMIT, off by default)
    const limited = await limitPastHeight(request, height, () => getHighestBlock().then(b => b ? Number(b.height) : null));
    if (limited) return limited;
    const { digest, ttl_ms } = await getHeightDigest(height);
    return NextResponse.json(digest, { headers: { "Cache-Control": `public, max-age=${Math.round(ttl_ms / 1000)}` } });
  } catch (error: unknown) {
    console.error("Error computing a height digest:", error);
    return NextResponse.json({ error: "Failed to compute the height digest" }, { status: 500 });
  }
}
