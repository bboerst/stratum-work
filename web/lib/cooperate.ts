/**
 * "Who would have to cooperate" on the redesigned Home (#454): per difficulty epoch, the fewest units that together
 * built more than half of the epoch's blocks, from the Template providers columns (/api/template-providers,
 * lib/templateProviders.ts), with the range the blocks we can't place leave open. Pure, unit-tested in
 * lib/__tests__/cooperate.test.ts; docs/methodology.md, "Who would have to cooperate".
 *
 *   units      each template provider (a producer group); miner-built blocks per template creator; blocks "not on our
 *              feeds" per pool (we didn't collect that pool's templates, so one pool is one unknown unit); every
 *              unidentified block and every ambiguous "several providers" block a unit of its own (nothing says two
 *              belong together).
 *   count k    the fewest units, largest first, whose blocks are strictly more than half of the epoch's blocks
 *              (blocks so far, for the current epoch). "More than half": 1,008 of 2,016 is not enough.
 *   range      the blocks we can't place (not on our feeds, unidentified, several providers) moved to where they could
 *              belong: `hi` each one a unit of its own (least concentrated), `lo` the smaller of all of them joining
 *              the largest unit and all of them one hidden unit (most concentrated). lo <= k <= hi.
 *
 * What the range does not cover: unmatched blocks fall back to the provider of the pool's largest node in the epoch,
 * not proven by the block's own transaction set, so fallback-credited blocks could belong elsewhere. The card says so
 * in words; it can't compute that range from these columns.
 */
import type { GroupColumn, TemplateGroup } from "./templateProviders";
import { NOT_ON_FEEDS, SEVERAL_PROVIDERS, UNIDENTIFIED } from "./templateProviders";

export interface Coalition {
  /** The fewest units above half of `tot`; null with no blocks. */
  k: number | null;
  /** Most and least concentrated placement of the unplaced blocks (equal to k when there are none, or they can't move it). */
  lo: number | null;
  hi: number | null;
  /** Blocks in the epoch (so far). */
  tot: number;
  /** Blocks the k largest units built. */
  top: number;
  /** Blocks we can't place: pools none of our feeds pay, unidentified pools, and ambiguous multi-provider matches. */
  notCollected: number;
  unidentified: number;
  several: number;
  /** Miner-built blocks (counted per template creator). */
  minerBuilt: number;
}

/** The fewest of `sizes` (any order) whose sum is strictly more than half of `tot`, and that sum; null if none is. */
export function fewestAboveHalf(sizes: readonly number[], tot: number): { k: number; top: number } | null {
  const sorted = [...sizes].filter(n => n > 0).sort((a, b) => b - a);
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) {
    sum += sorted[i];
    if (sum * 2 > tot) return { k: i + 1, top: sum };
  }
  return null;
}

/** A miner-built group's units: one per creator; blocks past the listed creators (capped server side) one each. */
function minerUnits(g: TemplateGroup): number[] {
  const listed = g.creators.map(([, n]) => n);
  const rest = g.n - listed.reduce((s, n) => s + n, 0);
  return rest > 0 ? [...listed, ...Array.from({ length: rest }, () => 1)] : listed;
}

/** One epoch column's coalition count and its range (rules above). */
export function coalition(col: Pick<GroupColumn, "tot" | "groups">): Coalition {
  const fixed: number[] = [];
  let notCollected = 0, unidentified = 0, several = 0, minerBuilt = 0;
  // the site's own units for the count; the unplaced ones separately for the range
  const siteUnplaced: number[] = [];
  for (const g of col.groups) {
    if (g.kind === "producer") fixed.push(g.n);
    else if (g.kind === "miner") { minerBuilt += g.n; fixed.push(...minerUnits(g)); }
    else if (g.name === UNIDENTIFIED) { unidentified += g.n; for (let i = 0; i < g.n; i++) siteUnplaced.push(1); }
    else if (g.name === SEVERAL_PROVIDERS) { several += g.n; for (let i = 0; i < g.n; i++) siteUnplaced.push(1); }
    else {
      // not on our feeds: one unit per pool (`via`), any blocks it doesn't list one each
      notCollected += g.n;
      const listed = g.name === NOT_ON_FEEDS ? g.via.map(([, n]) => n) : [g.n];
      siteUnplaced.push(...listed);
      const rest = g.n - listed.reduce((s, n) => s + n, 0);
      for (let i = 0; i < rest; i++) siteUnplaced.push(1);
    }
  }
  const tot = col.tot;
  const site = fewestAboveHalf([...fixed, ...siteUnplaced], tot);
  const moved = notCollected + unidentified + several;
  const best = fewestAboveHalf([...fixed, ...Array.from({ length: moved }, () => 1)], tot);
  const largest = fixed.length ? Math.max(...fixed) : 0;
  const joined = moved > 0 && fixed.length
    ? fewestAboveHalf([...fixed.filter((_, i) => i !== fixed.indexOf(largest)), largest + moved], tot)
    : best;
  const hidden = moved > 0 ? fewestAboveHalf([...fixed, moved], tot) : best;
  const worst = [joined?.k, hidden?.k].filter((x): x is number => x !== undefined);
  return {
    k: site?.k ?? null,
    lo: worst.length ? Math.min(...worst) : null,
    hi: best?.k ?? null,
    tot, top: site?.top ?? 0, notCollected, unidentified, several, minerBuilt,
  };
}

/** The epoch columns (any non-epoch column skipped), oldest first. */
export const epochColumnsOf = (columns: readonly GroupColumn[]): GroupColumn[] => columns.filter(c => columnFirst(c) !== null);

export const EPOCH_BLOCKS = 2016;

/** An epoch column's first height (its label, "977,760"); null if it doesn't parse. */
export function columnFirst(c: Pick<GroupColumn, "label">): number | null {
  const n = Number(c.label.replace(/,/g, ""));
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** Whether an epoch column holds the whole epoch (2,016 blocks), else it's the current one, so far. */
export const isComplete = (c: Pick<GroupColumn, "tot">) => c.tot >= EPOCH_BLOCKS;

/** "3", or "2–3" when the unplaced blocks could move the count. */
export function countText(c: Pick<Coalition, "k" | "lo" | "hi">): string {
  if (c.k === null) return "–";
  const lo = c.lo ?? c.k, hi = c.hi ?? c.k;
  return lo === hi ? String(c.k) : `${lo}–${hi}`;
}

/** One stacked column's bands, bottom up: the providers (largest first), miner-built, then the unplaced blocks. */
export interface Band { kind: "provider" | "other" | "miner" | "unplaced"; n: number; name: string; colour: string; group: TemplateGroup | null }

/** At most `named` providers keep their own band (and colour); smaller ones are one "other providers" band. */
export function columnBands(col: Pick<GroupColumn, "groups">, named: number, greyColour: string): Band[] {
  const producers = col.groups.filter(g => g.kind === "producer").sort((a, b) => b.n - a.n);
  const out: Band[] = producers.slice(0, named).map(g => ({ kind: "provider", n: g.n, name: g.name, colour: g.colour, group: g }));
  const rest = producers.slice(named).reduce((s, g) => s + g.n, 0);
  if (rest) out.push({ kind: "other", n: rest, name: `${producers.length - named} other providers`, colour: greyColour, group: null });
  for (const g of col.groups) if (g.kind === "miner") out.push({ kind: "miner", n: g.n, name: "miner-built", colour: g.colour, group: g });
  const unplaced = col.groups.filter(g => g.kind === "other").reduce((s, g) => s + g.n, 0);
  if (unplaced) out.push({ kind: "unplaced", n: unplaced, name: "not on our feeds", colour: "", group: null });
  return out;
}
