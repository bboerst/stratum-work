import { NextRequest, NextResponse } from "next/server";
import * as miningNotify from "@/lib/db/mining-notify";
import { maskTemplates } from "@/lib/connectionMask";
import { filterBlacklistedItems } from "@/lib/poolBlacklist";
import { getHighestBlock } from "@/lib/db/blocks";
import { limitPastHeight } from "@/lib/heightRateLimit";
import { withHeightConcurrency } from "@/lib/heightConcurrency";

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const height = searchParams.get('height');
  // connections=all (#321): every connection's templates, exact copies once, each with `conns`; anything else (or
  // nothing) keeps the default, one stream per pool.
  const connections = searchParams.get('connections') === 'all' ? 'all' : 'one';

  if (!height) {
    return NextResponse.json({ error: "Missing block height" }, { status: 400 });
  }

  try {
    const h = parseInt(height);
    if (isNaN(h)) return NextResponse.json({ error: "Invalid block height" }, { status: 400 });
    // Past heights per client (HEIGHT_RATE_LIMIT, off by default)
    const limited = await limitPastHeight(request, h, () => getHighestBlock().then(b => b ? Number(b.height) : null));
    if (limited) return limited;

    const respond = (records: miningNotify.MiningNotify[]) => {
      // The height page's template table: every template in full (coinbase, merkle branches), as the realtime
      // table shows them. POOL_BLACKLIST pools are left out at every height, as in the stream (#301); the analysis views
      // (first seen, /api/analysis-data, Forks) keep them at mined heights.
      // extranonce1 identifies the collector's connection: served masked (#105).
      const filtered = maskTemplates(filterBlacklistedItems(records, r => r.pool_name));
      return NextResponse.json(filtered);
    };

    // Heights already in the bounded past-height cache do not wait behind uncached DB reads (#366).
    const cached = Object.hasOwn(miningNotify, 'getCachedMiningNotifyByHeight')
      ? miningNotify.getCachedMiningNotifyByHeight(h, connections)
      : undefined;
    if (cached !== undefined) return respond(cached);

    return await withHeightConcurrency(request.signal, async () => {
      const records = await miningNotify.getMiningNotifyByHeight(h, connections);
      return respond(records);
    });
  } catch (error: Error | unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  }
}
