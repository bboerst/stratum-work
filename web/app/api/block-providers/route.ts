import { NextResponse } from "next/server";
// Relative imports, like the other routes, so it can be unit-tested
import { enableHistoricalData, getHighestBlock } from "../../../lib/db/blocks";
import { getCreditRows } from "../../../lib/db/block-providers";
import { CREDIT_BUCKET, EPOCH_BLOCKS, creditBlocks, type BlockCredit, type EpochProviders } from "../../../lib/blockProviders";
import { getEpochEvidence } from "../../../lib/providersEvidence";
import { getProvidersSummary } from "../../../lib/providersSummary";
import { GREY } from "../../../lib/templateProviders";
import { limitPastHeight } from "../../../lib/heightRateLimit";

export const dynamic = "force-dynamic";

/**
 * The template provider of each block in one bucket of heights, from the block's own transaction set (#441, #319;
 * lib/blockProviders.ts; docs/methodology.md, "A block's template provider"):
 *
 *   GET /api/block-providers?from=<h>   h a multiple of 16: the active chain's blocks at heights h .. h + 15
 *       { from, to, blocks: BlockCredit[] (height descending), generated_at (ms) }
 *
 * Per block: its state (provider, several, matched, not_matched, not_collected, empty, pending), the feeds whose
 * templates carried exactly its transaction set, and those feeds' provider groups in its epoch with their colours (as
 * on the Template providers page). The pool a block pays never picks its provider. No job ids, no template bytes.
 *
 * Blocks are at or below our tip: history, so POOL_BLACKLIST pools stay in (as in /api/block-template-matches and the
 * template providers). A bucket near the tip still changes (a new block; the backend fills a block's merkle path
 * later), so it is kept RECENT_MS; an older one OLD_MS. One read per bucket at a time; at most CACHE_ENTRIES buckets.
 * Charged as one past height (its highest) per client (HEIGHT_RATE_LIMIT, off by default).
 */
const RECENT_MS = 30_000;
const OLD_MS = 30 * 60_000;
const RECENT_HEIGHTS = 12;          // a bucket reaching this close to the tip counts as recent
const CACHE_ENTRIES = 400;

type Body = { from: number; to: number; blocks: BlockCredit[]; generated_at: number };
interface Entry { at: number; ttl: number; promise: Promise<Body> }
const store = globalThis as { __blockProviders?: Map<number, Entry> };
const cache = (store.__blockProviders ??= new Map());

/** The provider groups of one epoch, in the shape the credit needs (null: not counted). */
async function epochProviders(epoch: number): Promise<EpochProviders | null> {
  const e = await getEpochEvidence(epoch);
  if (!e) return null;
  const paid = new Set<string>();
  for (const n of e.nodes) if (n.pool) paid.add(n.pool);
  return { epoch, providers: e.providers, paid };
}

async function read(from: number): Promise<Body> {
  const to = from + CREDIT_BUCKET - 1;
  const rows = await getCreditRows(from, to);
  // the bucket's epochs and the one before each (a new epoch's first blocks use the last counted one)
  const wanted = new Set<number>();
  for (const r of rows) { const e = Math.floor(r.height / EPOCH_BLOCKS); wanted.add(e); wanted.add(e - 1); }
  const epochs = new Map<number, EpochProviders | null>();
  await Promise.all([...wanted].filter(e => e >= 0).map(async e => { epochs.set(e, await epochProviders(e)); }));
  // the colours of the Template providers page: its legend leads (pool name -> colour)
  const { summary } = await getProvidersSummary().catch(() => ({ summary: null }));
  const leads = new Map((summary?.legend ?? []).map(l => [l.name, l.colour] as [string, string]));
  return { from, to, blocks: creditBlocks(rows, epochs, leads, GREY), generated_at: Date.now() };
}

export async function GET(request: Request) {
  if (!enableHistoricalData) return NextResponse.json({ enabled: false });
  const raw = new URL(request.url).searchParams.get("from") ?? "";
  if (!/^(0|[1-9][0-9]{0,8})$/.test(raw) || Number(raw) % CREDIT_BUCKET !== 0) {
    return NextResponse.json({ error: `from must be a non-negative multiple of ${CREDIT_BUCKET}` }, { status: 400 });
  }
  const from = Number(raw);
  const readTip = () => getHighestBlock().then(b => (b ? Number(b.height) : null));
  const limited = await limitPastHeight(request, from + CREDIT_BUCKET - 1, readTip);
  if (limited) return limited;
  const now = Date.now();
  let entry = cache.get(from);
  if (!entry || now - entry.at > entry.ttl) {
    const tip = await readTip().catch(() => null);
    const recent = tip === null || from + CREDIT_BUCKET - 1 >= tip - RECENT_HEIGHTS;
    const promise = read(from);
    entry = { at: now, ttl: recent ? RECENT_MS : OLD_MS, promise };
    cache.delete(from);
    cache.set(from, entry);
    while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value as number);
    promise.catch(() => { if (cache.get(from)?.promise === promise) cache.delete(from); });
  }
  try {
    const body = await entry.promise;
    const maxAge = Math.round(entry.ttl / 1000);
    return NextResponse.json(body, { headers: { "Cache-Control": `public, max-age=${Math.min(maxAge, 300)}` } });
  } catch (error: unknown) {
    console.error(`Error reading block providers from ${from}:`, error);
    return NextResponse.json({ error: "Failed to read block providers" }, { status: 500 });
  }
}
