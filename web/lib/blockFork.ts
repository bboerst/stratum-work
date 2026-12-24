/**
 * The Block page's "Templates on more than one parent" card (#478; components/redesign/BlockForkLanes.tsx): one row
 * per feed that worked at the height, its runs (/api/forks/timeline, lib/forkLanes.ts) coloured by which parent they
 * built on, on the Block page timeline's axis (its zero, its end). Pure, unit-tested in lib/__tests__/blockFork.test.ts.
 * Nothing here is inferred: the parents' roles are the timeline's (lib/forksPage.ts roleOf), the arrivals
 * markerBlocks'. docs/methodology.md, "The Block page".
 */
import type { BlockBuilderCredit } from "./blockProviders";
import { laneRuns, type ParentRole } from "./forksPage";
import { markerBlocks } from "./forkTimelineAxis";
import type { ForkLanes } from "./forkLanes";
import type { ArrivalBlock } from "./forkTimelineAxis";

/** A run's colour: the active chain's block, a stale block, invalid (an invalid parent or invalid work), an unknown
 *  parent of another kind, the block before (going back). */
export type ForkColour = "active" | "stale" | "invalid" | "unknown" | "previous";
export const FORK_COLOURS: readonly ForkColour[] = ["active", "stale", "invalid", "unknown", "previous"];

export function colourOf(role: ParentRole, invalid: boolean): ForkColour {
  if (invalid || role === "invalid_parent") return "invalid";
  if (role === "canonical") return "active";
  if (role === "stale") return "stale";
  if (role === "previous") return "previous";
  return "unknown";
}

export interface ForkSeg {
  /** On the Block page timeline's axis: ms after its zero, clamped to [0, end]. */
  from: number;
  to: number;
  colour: ForkColour;
  role: ParentRole;
  invalid: boolean;
  /** An empty template (the coinbase alone): drawn soft. */
  empty: boolean;
}

export interface ForkRow { feed: string; segs: ForkSeg[] }

export interface ForkMark {
  /** On the axis (clamped); `before`: it arrived before the axis's zero and sits at its left edge. */
  t: number;
  before: boolean;
  height: number;
  miner: string | null;
  /** The block at the height itself (the next block), not one competing at height - 1. */
  next: boolean;
  best: boolean;
  /** No arrival recorded: placed at the first template on it. */
  firstWork: boolean;
  label: string;
  /** Template-provider credit for competing blocks at height - 1 (#463). */
  credit?: BlockBuilderCredit | null;
}

export interface BlockForkView {
  rows: ForkRow[];
  marks: ForkMark[];
  /** The colours drawn, in FORK_COLOURS order, and whether any run is empty (the legend). */
  colours: ForkColour[];
  anyEmpty: boolean;
}

type Lanes = Pick<ForkLanes, "height" | "from_ms" | "parents" | "lanes"> & { blocks: ArrivalBlock[] };

const fmt = (n: number) => n.toLocaleString("en-US");

/**
 * The card from the height's runs. `zeroMs`: the Block page timeline's zero (absolute ms; null: the runs' own first
 * template), `endMs`: its right end (ms after the zero). Runs before the zero start at it, runs after the end stop
 * there; a run wholly outside is dropped. Rows keep the runs' order (by first template).
 */
export function blockForkView(lanes: Lanes, zeroMs: number | null, endMs: number): BlockForkView {
  const zero = zeroMs ?? lanes.from_ms;
  const off = lanes.from_ms - zero;
  const clamp = (t: number) => Math.min(endMs, Math.max(0, t));
  const rows: ForkRow[] = [];
  const seen = new Set<ForkColour>();
  let anyEmpty = false;
  for (const l of lanes.lanes) {
    const segs: ForkSeg[] = [];
    for (const r of laneRuns(l, lanes.parents)) {
      const a = r.from + off, b = r.to + off;
      if (b < 0 || a > endMs) continue;
      const colour = colourOf(r.role, r.invalid);
      seen.add(colour);
      anyEmpty ||= r.empty;
      segs.push({ from: clamp(a), to: clamp(b), colour, role: r.role, invalid: r.invalid, empty: r.empty });
    }
    if (segs.length) rows.push({ feed: l.pool, segs });
  }
  const marks = markerBlocks(lanes.blocks).flatMap((b): ForkMark[] => {
    if (b.seen_ms === null || (b.height !== lanes.height && b.height !== lanes.height - 1)) return [];
    const t = b.seen_ms - zero;
    const next = b.height === lanes.height;
    const label = `${fmt(b.height)} ${b.miner ?? "unidentified"} ${b.firstWork ? "first built on" : "seen"}`;
    return [{
      t: clamp(t), before: t < 0, height: b.height, miner: b.miner ?? null, next, best: b.best, firstWork: !!b.firstWork, label,
      ...(b.credit !== undefined ? { credit: b.credit } : {}),
    }];
  }).sort((a, b) => a.t - b.t || Number(a.next) - Number(b.next));
  return { rows, marks, colours: FORK_COLOURS.filter(c => seen.has(c)), anyEmpty };
}

/**
 * Label lines for marks at x (px), each `w` px wide, in a chart `width` px wide: a label reads right of its line, else
 * left of it; it takes the first of `lines` lines where it overlaps no other, the next block's first. -1: no room (the
 * mark keeps its line and hover). Returns, per mark in input order, its line and whether it reads leftwards.
 */
export function placeLabels(marks: readonly { x: number; w: number; next: boolean }[], width: number, lines = 2): { line: number; left: boolean }[] {
  const used: [number, number][][] = Array.from({ length: lines }, () => []);
  const out = marks.map(() => ({ line: -1, left: false }));
  const order = marks.map((m, i) => i).sort((a, b) => Number(marks[b].next) - Number(marks[a].next));
  for (const i of order) {
    const { x, w } = marks[i];
    const left = x + w > width && x - w >= 0;
    const [from, to] = left ? [x - w, x] : [x, x + w];
    const line = used.findIndex(u => u.every(([a, b]) => to < a || from > b));
    if (line >= 0) { used[line].push([from, to]); out[i] = { line, left }; }
  }
  return out;
}
