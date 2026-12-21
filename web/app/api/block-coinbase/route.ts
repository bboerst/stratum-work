import { NextResponse } from "next/server";
// Relative imports, like the other routes, so it can be unit-tested
import { enableHistoricalData, getHighestBlock } from "../../../lib/db/blocks";
import { getBlockCoinbases, type BlockCoinbaseSql } from "../../../lib/db/block-coinbase";
import { limitPastHeight } from "../../../lib/heightRateLimit";

export const dynamic = "force-dynamic";

/**
 * The coinbase transaction of each block stored at a height (#478; lib/db/block-coinbase.ts), for the Block page's
 * Coinbase card (lib/blockCoinbase.ts decodes it in the browser):
 *
 *   GET /api/block-coinbase?height=<h>
 *       { height, blocks: [{ hash, txid, coinbase }] }: per block at h on our best chain, its stored txid and coinbase
 *       bytes (hex, witness stripped); null where not stored yet.
 *
 * A mined block's coinbase is public (on chain): the bytes are served as stored. The backend can fill a block's
 * coinbase later, so a height is kept CACHE_MS; at most CACHE_ENTRIES heights; one read per height at a time.
 */
const CACHE_MS = 5 * 60_000;
const CACHE_ENTRIES = 300;
type Body = { height: number; blocks: { hash: string; txid: string | null; coinbase: string | null }[] };
const store = globalThis as { __blockCoinbase?: Map<number, { at: number; promise: Promise<Body> }> };
const cache = (store.__blockCoinbase ??= new Map());

async function read(height: number): Promise<Body> {
  const rows: BlockCoinbaseSql[] = await getBlockCoinbases(height);
  return { height, blocks: rows.map(r => ({ hash: r.block_hash, txid: r.txid, coinbase: r.coinbase })) };
}

export async function GET(request: Request) {
  if (!enableHistoricalData) return NextResponse.json({ enabled: false });
  const raw = new URL(request.url).searchParams.get("height") ?? "";
  if (!/^[1-9][0-9]{0,8}$/.test(raw)) return NextResponse.json({ error: "height must be a positive integer" }, { status: 400 });
  const height = Number(raw);
  // Past heights per client (HEIGHT_RATE_LIMIT, off by default)
  const limited = await limitPastHeight(request, height, () => getHighestBlock().then(b => b ? Number(b.height) : null));
  if (limited) return limited;
  const now = Date.now();
  let entry = cache.get(height);
  if (!entry || now - entry.at > CACHE_MS) {
    const promise = read(height);
    entry = { at: now, promise };
    cache.delete(height);
    cache.set(height, entry);
    while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value as number);
    promise.catch(() => { if (cache.get(height)?.promise === promise) cache.delete(height); });
  }
  try {
    return NextResponse.json(await entry.promise, { headers: { "Cache-Control": "public, max-age=60" } });
  } catch (error: unknown) {
    console.error(`Error reading the block coinbase at ${height}:`, error);
    return NextResponse.json({ error: "Failed to read the block's coinbase" }, { status: 500 });
  }
}
