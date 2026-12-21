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

/** How far the selected tile's ring (and the cube's side) reaches past the tile's box, in px (BlocksStrip.module.css .ring). */
export const RING_REACH = { left: 5, right: 10 } as const;

export interface StripGeometry {
  /** the selected tile's left edge in the scroll content (as if scrollLeft were 0) and its width */
  tileLeft: number;
  tileWidth: number;
  /** how much of the strip's left the sticky live tile covers, measured */
  covered: number;
  /** the strip's visible width and how far it can scroll */
  view: number;
  maxScroll: number;
}

/**
 * Where to scroll the strip so the selected tile, ring included, sits wholly in the room right of the sticky live tile
 * (#447): centred in that room when it fits, else starting at the room's left edge; never past either end.
 */
export function stripScrollFor({ tileLeft, tileWidth, covered, view, maxScroll }: StripGeometry): number {
  const left = tileLeft - RING_REACH.left;
  const width = tileWidth + RING_REACH.left + RING_REACH.right;
  const room = view - covered;
  const target = left - covered - Math.max(0, (room - width) / 2);
  return Math.round(Math.min(Math.max(0, maxScroll), Math.max(0, target)));
}

/** The widest a tile may be so it fits in the room right of the live tile, ring included (never under `floor`). */
export function stripTileMax(covered: number, view: number, floor = 96): number {
  return Math.max(floor, Math.floor(view - covered - RING_REACH.left - RING_REACH.right));
}

export type UnattributedCreditState = Exclude<BlockCredit["state"], "provider" | "several">;

/** A block's pool name when identified by its coinbase (payout address or tag), else null. */
export function knownPoolName(pool: string | null | undefined): string | null {
  const name = pool?.trim();
  if (!name || name.toLowerCase() === "unknown") return null;
  return name;
}

/** The status label for a block whose template provider isn't shown on the strip tile. */
export function unattributedStatus(state: UnattributedCreditState): string {
  switch (state) {
    case "matched": return "no provider";
    case "not_matched": return "not matched";
    case "not_collected": return "pool not collected";
    case "empty": return "empty";
    case "pending": return "matching…";
  }
}
