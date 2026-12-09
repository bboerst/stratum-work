/**
 * Pure helpers behind the redesign's blocks strip (#441): merging block pages and stream events, which credit buckets
 * to (re)fetch, which pools are building on the tip, and a block's age label. Unit-tested in
 * lib/__tests__/stripBlocks.test.ts; the hooks are in visuals/framework/data.ts.
 */
import type { Block } from "@/types/blockTypes";
import { CREDIT_BUCKET, bucketOf, type BlockCredit } from "./blockProviders";

/** Merge blocks into a list, one per height (a later copy of a height replaces the earlier), height descending. */
export function mergeBlocks(prev: readonly Block[], incoming: readonly Block[]): Block[] {
  if (incoming.length === 0) return prev as Block[];
  const by = new Map(prev.map(b => [b.height, b]));
  let changed = false;
  for (const b of incoming) {
    if (!b || typeof b.height !== "number" || typeof b.block_hash !== "string") continue;
    const old = by.get(b.height);
    if (old && old.block_hash === b.block_hash && (old.stale_siblings?.length ?? 0) >= (b.stale_siblings?.length ?? 0)) continue;
    by.set(b.height, old && old.block_hash === b.block_hash ? { ...old, ...b } : b);
    changed = true;
  }
  return changed ? [...by.values()].sort((a, b) => b.height - a.height) : (prev as Block[]);
}

export interface BucketState { at: number; credits: BlockCredit[] }

/**
 * The buckets to fetch for `heights`: those never fetched, and (no sooner than `retryMs` after the last fetch) those
 * that still lack one of the heights (a new block) or hold a pending block (its merkle path not stored yet).
 */
export function bucketsToFetch(heights: readonly number[], have: ReadonlyMap<number, BucketState>, inFlight: ReadonlySet<number>,
  now: number, retryMs: number): number[] {
  const want = new Map<number, number[]>();
  for (const h of heights) {
    if (h < 0) continue;
    const b = bucketOf(h);
    if (!want.has(b)) want.set(b, []);
    want.get(b)!.push(h);
  }
  const out: number[] = [];
  for (const [b, hs] of want) {
    if (inFlight.has(b)) continue;
    const s = have.get(b);
    if (!s) { out.push(b); continue; }
    if (now - s.at < retryMs) continue;
    const known = new Set(s.credits.map(c => c.height));
    if (hs.some(h => !known.has(h)) || s.credits.some(c => c.state === "pending")) out.push(b);
  }
  return out.sort((a, b) => b - a);
}

export { CREDIT_BUCKET };

/** Per pool, whether its latest template is for the height being mined (`height`). Pools by name. */
export function tipPools(latest: ReadonlyMap<string, number>, height: number | null): { pool: string; onTip: boolean }[] {
  return [...latest].map(([pool, h]) => ({ pool, onTip: height !== null && h >= height }))
    .sort((a, b) => (a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : 0));
}

/** A block's age, short: "now", "4m", "2h 5m", "3d". `timestamp` is ms or s since the epoch (both arrive). */
export function ageLabel(timestamp: number, now: number): string {
  const ms = timestamp < 1e12 ? timestamp * 1000 : timestamp;
  const m = Math.floor(Math.max(0, now - ms) / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  return `${Math.floor(h / 24)}d`;
}
