import { NextResponse } from "next/server";
// Relative imports so the route can be unit-tested (lib/__tests__/providersEvidenceRoute.test.ts)
import { enableHistoricalData } from "../../../../lib/db/blocks";
import { getEvidence, parseEpoch } from "../../../../lib/providersEvidence";
import { providersReadMe } from "../../../../lib/providersReadMe";

export const dynamic = "force-dynamic";

/**
 * The evidence behind one difficulty epoch's template providers (lib/providersEvidence.ts; docs/methodology.md,
 * "Template providers"): which pool each feed's templates pay, which feeds share a provider, and how many transaction
 * sets each pair of nodes shares. The same facts as text, for AI agents: /llms/providers.
 *
 *   GET /api/template-providers/evidence[?epoch=<N>|current|last]
 *       epoch: a difficulty epoch's number (its first height / 2,016), `current` (the epoch our tip is in: provisional)
 *       or `last` (the one before it, the last full epoch: the default).
 *       { read_me (how to read and word it: lib/providersReadMe.ts), epoch, first_height, last_height, heights_counted (of 2,016), blocks (the epoch's blocks on the active
 *         chain), complete (every height counted and every block stored: final), first_block_ms, last_block_ms,
 *         tip_height, generated_at (ms: when it was computed, not when it was served), share_min, sets_min (the rule),
 *         nodes: [{ feed, pool (the pool its templates pay; null: unidentified), sets, templates, provider }],
 *         providers: [{ feeds, payers, nodes, blocks, block_pools: [{ pool, blocks }] }]   (most blocks first),
 *         other_blocks: { miner_built, not_on_our_feeds, unidentified, several_providers? },
 *         pair_fields: ["a", "b", "shared", "share"],
 *         pairs: [[a, b, shared, share]]   (node indices; the sets both received; that over the smaller node's sets,
 *                                           rounded down to 4 places; the largest share first) }
 *       `provider` and `nodes` are indices into `providers` and `nodes`. A provider's feeds, payers and blocks are
 *       those of /api/template-providers' group for that epoch (one grouping, one block rule). Pairs that share no set
 *       are left out; pairs are rows of four numbers, not objects, which keeps an epoch to tens of KB.
 *       400 for another epoch value; 404 while that epoch has no counted heights (the current epoch's first two hours,
 *       an epoch before counting began or one that hasn't begun; also before the migration has created the tables),
 *       or with historical data disabled.
 *
 * Never a payout script or address: a node is its feed and its pool's name. POOL_BLACKLIST hides live work only, so
 * excluded pools are counted here like any other, as in /api/template-providers: the transaction sets are counted per
 * height once its receive window has closed (history). Cached per epoch and process (lib/providersEvidence.ts): the
 * current epoch is computed at most every 5 minutes and never served more than 15 minutes old; a complete epoch
 * doesn't change and is kept for an hour.
 */
export async function GET(request: Request) {
  if (!enableHistoricalData) return NextResponse.json({ error: "historical data is disabled" }, { status: 404 });
  const value = new URL(request.url).searchParams.get("epoch");
  const selector = parseEpoch(value);
  if (selector === null) {
    return NextResponse.json({ error: "epoch must be a difficulty epoch's number, current or last" }, { status: 400 });
  }
  try {
    const evidence = await getEvidence(selector);
    if (!evidence) {
      return NextResponse.json({ error: `no transaction sets counted for epoch ${selector} (a height is counted two hours after its block)` }, { status: 404 });
    }
    // an epoch by number that is complete won't change; "last" and "current" move on with the tip
    const maxAge = typeof selector === "number" && evidence.complete ? 3600 : 60;
    return NextResponse.json({ read_me: providersReadMe(request), ...evidence }, { headers: { "Cache-Control": `public, max-age=${maxAge}` } });
  } catch (error: unknown) {
    // the tables aren't there yet (the web deployed before the migration): nothing counted, like an empty table
    if ((error as { code?: string })?.code === "42P01") {
      console.warn("Template providers evidence: the template_set tables don't exist yet (migration pending)");
      return NextResponse.json({ error: "no transaction sets counted yet" }, { status: 404 });
    }
    console.error("Error reading template providers evidence:", error);
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  }
}
