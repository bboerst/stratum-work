/**
 * The Forks tile on the redesign's Home (#478; mockup docs/design/redesign/home-simple-2.html): per fork episode, how
 * much of the hashrate (as share of blocks) built on each competing block over time, from the height's runs
 * (/api/forks/timeline, lib/forkLanes.ts). Pure, unit-tested in lib/__tests__/homeForks.test.ts; docs/methodology.md,
 * "Forks on Home".
 *
 *   row          one per height h with Bitcoin episodes (stale, invalid parent, never appeared, unknown block, invalid
 *                coinbase; another chain's are left out): the two blocks competing at h - 1.
 *   winner       our active chain's block at h - 1 (the timeline's `active`).
 *   other        the episode's parent (when it isn't the winner): a stale block, an invalid parent, a parent that never
 *                appeared, a block we never got. An invalid coinbase on our own chain has no other block.
 *   weight       each feed weighs the share of blocks of the pool its templates pay, in the fork's epoch, split evenly
 *                over that pool's feeds in the episode (so a pool with three feeds counts once). A feed with no pool
 *                weighs nothing. Modelled: share of blocks stands in for hashrate.
 *   when         a feed counts on a block from its first template on it until it switches or its lane ends (its first
 *                template for the next height). Runs on any other parent (the block before, a third block) aren't
 *                drawn. Times are ms after the height's first template.
 *   end          the next block (height h): our node's arrival where recorded, else the first template on it
 *                (markerBlocks); with neither, the first feed moving on to the next height.
 */
import type { BlockBuilderCredit } from "./blockProviders";
import type { ForkLanes, LaneRun } from "./forkLanes";
import { markerBlocks, type ArrivalBlock } from "./forkTimelineAxis";
import { groupOf, type ForkGroup } from "./forksPage";
import { SHARE_WINDOW, type FeedShare } from "./feedShares";
import { poolShareAt } from "./homeProviders";
import type { GroupColumn } from "./templateProviders";

export type ForkTileKind = "stale" | "invalid_parent" | "never_appeared" | "bitcoin_block" | "invalid_coinbase" | "undetermined";
export const TILE_KINDS: ReadonlySet<string> = new Set(["stale", "invalid_parent", "never_appeared", "bitcoin_block", "invalid_coinbase"]);

/** What the tile reads of an episode (lib/forksPage.ts ForkEpisode). */
export interface TileEpisode { parent: string; height: number; kind: string; first_ms: number | null; from_ms?: number }

export type Lanes = Pick<ForkLanes, "height" | "active" | "from_ms" | "parents" | "lanes"> & { blocks: ArrivalBlock[] };

/** [full, empty, invalid] share of blocks, percent. */
export type Mix = [number, number, number];
export interface ForkStep { t: number; win: Mix; other: Mix }
export interface Arrival { t: number; firstWork: boolean }

export interface ForkView {
  height: number;            // h: the templates' height
  firstMs: number | null;    // the episode's first template (absolute ms), for its age
  winner: { hash: string | null; name: string | null; arrival: Arrival | null; credit?: BlockBuilderCredit | null };
  other: { hash: string | null; kind: ForkTileKind; name: string | null; arrival: Arrival | null; recorded: boolean; credit?: BlockBuilderCredit | null };
  next: { name: string | null; arrival: Arrival | null };
  end: number;               // where the race ends, ms
  steps: ForkStep[];         // from 0; each lasts until the next step's t (the last one until `end`)
  endShares: [number, number];
}

/** The Forks page's kinds: the tile's, and an undetermined parent (drawn dim, labelled "undetermined"). */
export const PAGE_KINDS: ReadonlySet<string> = new Set([...TILE_KINDS, "undetermined"]);

export interface HeightRow<E extends TileEpisode = TileEpisode> { height: number; episodes: E[] }

/** Episodes grouped by height, newest first, only the given kinds (the tile's by default). */
export function tileHeights<E extends TileEpisode>(episodes: readonly E[], kinds: ReadonlySet<string> = TILE_KINDS): HeightRow<E>[] {
  const by = new Map<number, E[]>();
  for (const e of episodes) {
    if (!kinds.has(e.kind)) continue;
    if (!by.has(e.height)) by.set(e.height, []);
    by.get(e.height)!.push(e);
  }
  return [...by].sort((a, b) => b[0] - a[0]).map(([height, eps]) => ({ height, episodes: eps }));
}

export interface ListedHeights<E extends TileEpisode = TileEpisode> {
  rows: HeightRow<E>[];
  /** Per group, the distinct Bitcoin heights with an episode of it (matches what toggling that filter shows). */
  counts: Partial<Record<ForkGroup, number>>;
  /** Per group, the Bitcoin episodes of it (exceeds `counts[g]` when one height has several episodes of the same group). */
  episodeCounts: Partial<Record<ForkGroup, number>>;
  /** Episodes inside the currently listed `rows`. */
  shownEpisodes: number;
}

/**
 * The Forks page's list (components/redesign/ForksPage.tsx): the tile's rows over every kind of Bitcoin episode, a
 * height shown when any of its episodes is in a chosen filter group (lib/forksPage.ts groupOf; the row then draws all
 * of them, as the tile does). counts: per group, the heights with an episode of it; episodeCounts: the episodes.
 */
export function listHeights<E extends TileEpisode>(episodes: readonly E[], on: ReadonlySet<ForkGroup>): ListedHeights<E> {
  const all = tileHeights(episodes, PAGE_KINDS);
  const counts: Partial<Record<ForkGroup, number>> = {};
  const episodeCounts: Partial<Record<ForkGroup, number>> = {};
  for (const r of all) {
    for (const e of r.episodes) {
      const g = groupOf(e);
      episodeCounts[g] = (episodeCounts[g] ?? 0) + 1;
    }
    for (const g of new Set(r.episodes.map(groupOf))) counts[g] = (counts[g] ?? 0) + 1;
  }
  const rows = all.filter(r => r.episodes.some(e => on.has(groupOf(e))));
  const shownEpisodes = rows.reduce((s, r) => s + r.episodes.length, 0);
  return { rows, counts, episodeCounts, shownEpisodes };
}

/**
 * A pool's share of blocks (percent) for a fork at `height`: in the fork's epoch (the Template providers column holding
 * height - 1), else its share of the last 2,016 blocks from the feeds' shares; null when neither says.
 */
export function poolShares(columns: readonly GroupColumn[] | null, byFeed: ReadonlyMap<string, FeedShare> | null): (height: number, pool: string) => number | null {
  const recent = new Map<string, number>();
  for (const f of byFeed?.values() ?? []) if (f.pool && f.blocks !== null) recent.set(f.pool, (f.blocks / SHARE_WINDOW) * 100);
  return (height, pool) => (columns ? poolShareAt(columns, height - 1, pool) : null) ?? recent.get(pool) ?? null;
}

/** The rows' views, for the rows whose lanes are read (a row whose read failed or is pending is left out). */
export function forkViews(rows: readonly HeightRow[], lanes: ReadonlyMap<number, Lanes | null>, columns: readonly GroupColumn[] | null,
  byFeed: ReadonlyMap<string, FeedShare> | null): ForkView[] {
  const payer = (f: string) => byFeed?.get(f)?.pool ?? null;
  const share = poolShares(columns, byFeed);
  return rows.flatMap(r => {
    const l = lanes.get(r.height);
    return l ? [forkView(r.episodes, l, feedWeights(l.lanes.map(x => x.pool), payer, p => share(r.height, p)))] : [];
  });
}

/** The time axis's end shared by every row: ten minutes, or the longest row. */
export function axisMax(views: readonly Pick<ForkView, "end">[]): number {
  return Math.max(600_000, ...views.map(v => v.end));
}

/**
 * Each feed's weight (percent of blocks): `payer` names the pool a feed's templates pay (null: none), `share` that
 * pool's share of blocks in the fork's epoch (null: unknown, weighs nothing). Split evenly over the pool's feeds here.
 */
export function feedWeights(feeds: readonly string[], payer: (feed: string) => string | null, share: (pool: string) => number | null): Map<string, number> {
  const per = new Map<string, number>();
  for (const f of feeds) { const p = payer(f); if (p) per.set(p, (per.get(p) ?? 0) + 1); }
  return new Map(feeds.map(f => {
    const p = payer(f);
    const s = p ? share(p) : null;
    return [f, p && s !== null ? s / per.get(p)! : 0];
  }));
}

const zero = (): Mix => [0, 0, 0];
const runAt = (runs: readonly LaneRun[], t: number): LaneRun | null => {
  let cur: LaneRun | null = null;
  for (const r of runs) if (r[0] <= t) cur = r; else break;
  return cur;
};

/** One height's view (rules above). `weights` from feedWeights over the lanes' feeds. */
export function forkView(eps: readonly TileEpisode[], lanes: Lanes, weights: ReadonlyMap<string, number>): ForkView {
  const active = lanes.active;
  const main = eps.find(e => e.parent !== active && e.kind !== "invalid_coinbase") ?? eps.find(e => e.parent !== active) ?? eps[0];
  const otherHash = main && main.parent !== active ? main.parent : null;
  const kind = (otherHash === null ? "invalid_coinbase" : TILE_KINDS.has(main.kind) ? main.kind : "undetermined") as ForkTileKind;
  const marks = markerBlocks(lanes.blocks);
  const arrivalOf = (hash: string | null, height: number): Arrival | null => {
    const b = hash ? marks.find(m => m.hash === hash && m.height === height) : null;
    return b && b.seen_ms !== null ? { t: b.seen_ms - lanes.from_ms, firstWork: !!b.firstWork } : null;
  };
  const blockOf = (hash: string | null) => (hash ? lanes.blocks.find(b => b.hash === hash) : undefined);
  const nextBlock = lanes.blocks.find(b => b.height === lanes.height && b.best) ?? lanes.blocks.find(b => b.height === lanes.height);
  const nextArrival = nextBlock ? arrivalOf(nextBlock.hash, lanes.height) : null;
  const laneEnd = lanes.lanes.length ? Math.min(...lanes.lanes.map(l => l.end)) : 0;
  const end = Math.max(0, nextArrival ? nextArrival.t : laneEnd);

  const side = (r: LaneRun): "win" | "other" | null => {
    const h = lanes.parents[r[1]]?.hash;
    return h !== undefined && h === active ? "win" : h !== undefined && h === otherHash ? "other" : null;
  };
  const stateAt = (t: number) => {
    const c = { win: zero(), other: zero() };
    for (const l of lanes.lanes) {
      if (t >= Math.min(l.end, end)) continue;
      const r = runAt(l.runs, t);
      const s = r && side(r);
      if (!r || !s) continue;
      c[s][r[2] ? 2 : r[3] ? 1 : 0] += weights.get(l.pool) ?? 0;
    }
    return c;
  };
  const times = [...new Set([0, ...lanes.lanes.flatMap(l => [...l.runs.map(r => r[0]), l.end])])].filter(t => t >= 0 && t < end).sort((a, b) => a - b);
  const steps: ForkStep[] = [];
  for (const t of times) {
    const s = stateAt(t);
    const last = steps.at(-1);
    if (last && same(last.win, s.win) && same(last.other, s.other)) continue;
    steps.push({ t, ...s });
  }
  // just before the first feed moved on to the next height (or the next block arrived)
  const before = stateAt(Math.max(0, Math.min(end, laneEnd) - 1));
  const sum = (m: Mix) => m[0] + m[1] + m[2];
  const firsts = eps.map(e => e.first_ms).filter((x): x is number => x !== null);
  const winBlock = blockOf(active), otherBlock = blockOf(otherHash);
  return {
    height: lanes.height,
    firstMs: firsts.length ? Math.min(...firsts) : null,
    winner: {
      hash: active, name: winBlock?.miner ?? null, arrival: arrivalOf(active, lanes.height - 1),
      ...(winBlock?.credit !== undefined ? { credit: winBlock.credit } : {}),
    },
    other: {
      hash: otherHash, kind, name: otherBlock?.miner ?? null, arrival: arrivalOf(otherHash, lanes.height - 1), recorded: !!otherBlock,
      ...(otherBlock?.credit !== undefined ? { credit: otherBlock.credit } : {}),
    },
    next: { name: nextBlock?.miner ?? null, arrival: nextArrival },
    end,
    steps,
    endShares: [sum(before.win), sum(before.other)],
  };
}

const same = (a: Mix, b: Mix) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

/** The tile's time axis: log scale from 0 to `max` ms over `width` px (shared by every row). */
export function logX(max: number, width: number): (t: number) => number {
  const d = Math.log10(1 + Math.max(max, 1) / 40);
  return t => (Math.log10(1 + Math.max(0, t) / 40) / d) * width;
}

/**
 * Clamp an SVG label of width `labelW` around `x` inside [0, w]: "start" at the left edge, "end" at the right edge,
 * "middle" otherwise, so labels never spill out of the chart column over adjacent text or past the card edge.
 */
export function clampLabel(x: number, labelW: number, w: number): { x: number; anchor: "start" | "middle" | "end" } {
  const half = labelW / 2;
  if (w <= labelW || x <= half) return { x: 0, anchor: "start" };
  if (x >= w - half) return { x: w, anchor: "end" };
  return { x, anchor: "middle" };
}

/** "29d", "3h", "12m", "40s": how long ago, for a row's header. */
export function agoText(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
