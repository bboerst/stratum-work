/**
 * "Who would have to cooperate" (#327, #454): per difficulty epoch, the fewest operator units that together built
 * strictly more than 1/3 (k33) and strictly more than 1/2 (k50) of the epoch's blocks, from the Template providers
 * columns (/api/template-providers, lib/templateProviders.ts), with their error bands and proven-block coverage.
 * Pure, unit-tested in lib/__tests__/cooperate.test.ts; docs/methodology.md, "Who would have to cooperate".
 *
 *   units      operator units: template-provider groups joined whenever their nodes pay the same identified pool
 *              (excluding unidentified payers and renter-chosen marketplaces, NEVER_FOREIGN_POOLS). When a column
 *              carries server-derived `op` indices (computed over all epoch nodes including zero-block bridging
 *              providers), those are used directly; otherwise union-find joins producer groups sharing any identified
 *              payer in `payers`. Miner-built blocks stay one unit per template creator (blocks past CREATORS_MAX one
 *              each). Blocks "not on our feeds" are one unit per pool (`via`) in the point count; every unidentified
 *              block and every ambiguous "several providers" block is a unit of its own.
 *   counts     the fewest units, largest first, whose blocks are strictly more than 1/3 (`sum * 3 > tot`) and strictly
 *              more than 1/2 (`sum * 2 > tot`) of the epoch's blocks (blocks so far, for the current epoch). Also
 *              computes the top `k - 1` share and margin to the threshold so flat integers show how close the epoch is
 *              to dropping by one.
 *   range      combines two sources of uncertainty into `[lo, hi]` (always `lo <= k <= hi`):
 *              - unplaced blocks (not on our feeds, unidentified, several providers): `unplacedHi` splits every
 *                unplaced block into its own unit; `unplacedLo` puts all of them in the largest unit or in one hidden
 *                unit (whichever lowers the count more).
 *              - partially sharing operator pairs (`partial_pairs`, pairs of distinct operators whose exact mined
 *                block sets matched above chance): merging connected components of `partial_pairs` into one decision
 *                unit gives `partialLo`, and combining that with unplaced blocks gives `lo`.
 *   proven     when the column carries exact-match credit coverage (`proven` + per-group `proven_n`), also computes
 *              `provenLo..provenHi` (moving every non-miner block not uniquely proven by an exact template match:
 *              pool-name fallback, multi-match tiebreak, and unplaced blocks). `provenLo <= lo <= k <= hi <= provenHi`.
 */
import type { GroupColumn, TemplateGroup } from "./templateProviders";
import { isExcludedOperatorPayer, NOT_ON_FEEDS, SEVERAL_PROVIDERS, UNIDENTIFIED } from "./templateProviders";

export interface ThresholdCoalition {
  /** Fewest operator units strictly above the threshold under the epoch's credit rule; null with no blocks. */
  k: number | null;
  /** Most concentrated count combining unplaced blocks and partially sharing operator pairs (`lo <= k`). */
  lo: number | null;
  /** Least concentrated count over unplaced blocks (`k <= hi`). */
  hi: number | null;
  /** Unplaced-only range (keeping partially sharing operators apart). */
  unplacedLo: number | null;
  unplacedHi: number | null;
  /** Count when partially sharing operator pairs are merged into one decision unit (unplaced blocks as in `k`). */
  partialLo: number | null;
  /** Worst-case proven-only lower bound (null when match coverage `proven` is absent on the column). */
  provenLo: number | null;
  /** Least-concentrated proven-only upper bound (null when match coverage `proven` is absent on the column). */
  provenHi: number | null;
  /** Blocks built by the `k` largest units. */
  top: number;
  /** Blocks built by the `k - 1` largest units (0 when `k <= 1` or `k` is null). */
  topMinusOne: number;
  /** Extra blocks the top `k - 1` units would need to strictly exceed the threshold (null when `k <= 1` or null). */
  marginBlocks: number | null;
  /** Percentage points the top `k - 1` units sit below the threshold (null when `k <= 1` or null). */
  marginPct: number | null;
}

export interface Coalition {
  /** Mirror of `k50.k` / `k50.lo` / `k50.hi` / `k50.top` for callers that only need > 1/2. */
  k: number | null;
  lo: number | null;
  hi: number | null;
  /** Blocks in the epoch (so far). */
  tot: number;
  /** Blocks the `k50.k` largest operator units built. */
  top: number;
  /** Full operator-level coalition metrics for > 1/2 and > 1/3. */
  k50: ThresholdCoalition;
  k33: ThresholdCoalition;
  /** Distinct operator units with producer blocks in the epoch. */
  operators: number;
  /** Number of partially sharing operator pairs detected from exact mined-block cross-matches. */
  partialPairs: number;
  /** Credit coverage breakdown (null when the column predates exact-match coverage metadata). */
  proven: number | null;
  tiebreak: number | null;
  byName: number | null;
  /** Blocks we can't place: pools none of our feeds pay, unidentified pools, and ambiguous multi-provider matches. */
  notCollected: number;
  unidentified: number;
  several: number;
  /** Miner-built blocks (counted per template creator). */
  minerBuilt: number;
}

/**
 * The fewest of `sizes` (any order) whose sum is strictly more than `num / den` of `tot` (`sum * den > tot * num`),
 * plus that sum (`top`), the sum of the `k - 1` largest (`topMinusOne`), and the extra blocks (`margin`) needed for
 * those `k - 1` units to strictly exceed `num / den`. Null when `tot <= 0` or the units cannot strictly exceed it.
 */
export function fewestAbove(
  sizes: readonly number[],
  tot: number,
  num: number,
  den: number,
): { k: number; top: number; topMinusOne: number; margin: number } | null {
  if (tot <= 0 || num <= 0 || den <= 0) return null;
  const sorted = [...sizes].filter(n => n > 0).sort((a, b) => b - a);
  const needed = Math.floor((tot * num) / den) + 1;
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) {
    const prev = sum;
    sum += sorted[i];
    if (sum * den > tot * num) {
      return { k: i + 1, top: sum, topMinusOne: prev, margin: needed - prev };
    }
  }
  return null;
}

/** The fewest of `sizes` (any order) whose sum is strictly more than half of `tot`, and that sum; null if none is. */
export function fewestAboveHalf(sizes: readonly number[], tot: number): { k: number; top: number } | null {
  const r = fewestAbove(sizes, tot, 1, 2);
  return r ? { k: r.k, top: r.top } : null;
}

/** A miner-built group's units: one per creator; blocks past the listed creators (capped server side) one each. */
function minerUnits(g: TemplateGroup): number[] {
  const listed = g.creators.map(([, n]) => n);
  const rest = g.n - listed.reduce((s, n) => s + n, 0);
  return rest > 0 ? [...listed, ...Array.from({ length: rest }, () => 1)] : listed;
}

interface OperatorUnits {
  /** Total blocks per operator unit (index 0..operators-1). */
  totals: number[];
  /** Proven blocks per operator unit (index 0..operators-1), when `hasProven` is true. */
  proven: number[];
  /** Operator totals after merging connected components of `partialPairs`. */
  partialTotals: number[];
  /** Operator proven blocks after merging connected components of `partialPairs`. */
  partialProven: number[];
  /** Whether per-group `proven_n` / column `proven` coverage data is available. */
  hasProven: boolean;
  /** Number of valid distinct operator pairs in `partialPairs`. */
  partialPairCount: number;
}

/** Group producer `TemplateGroup`s into operator units (using `g.op` when present, else union-find on shared payers). */
function buildOperatorUnits(
  producers: readonly TemplateGroup[],
  partialPairs: readonly [number, number][] | undefined,
  colProven: number | undefined,
): OperatorUnits {
  const n = producers.length;
  const hasServerOp = n > 0 && producers.every(g => typeof g.op === "number");
  const opIndexOf = new Map<number, number>(); // producer index -> dense operator id
  let opCount = 0;

  if (hasServerOp) {
    const dense = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      const raw = producers[i].op!;
      let id = dense.get(raw);
      if (id === undefined) { id = opCount++; dense.set(raw, id); }
      opIndexOf.set(i, id);
    }
  } else {
    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (x: number): number => {
      let r = x;
      while (parent[r] !== r) r = parent[r];
      let y = x;
      while (parent[y] !== r) { const nx = parent[y]; parent[y] = r; y = nx; }
      return r;
    };
    const byPayer = new Map<string, number[]>();
    for (let i = 0; i < n; i++) {
      for (const payer of producers[i].payers) {
        if (isExcludedOperatorPayer(payer)) continue;
        const key = payer.trim().toLowerCase();
        let list = byPayer.get(key);
        if (!list) { list = []; byPayer.set(key, list); }
        list.push(i);
      }
    }
    for (const idxs of byPayer.values()) {
      for (let k = 1; k < idxs.length; k++) {
        const ra = find(idxs[0]), rb = find(idxs[k]);
        if (ra !== rb) {
          if (ra < rb) parent[rb] = ra;
          else parent[ra] = rb;
        }
      }
    }
    const dense = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      const r = find(i);
      let id = dense.get(r);
      if (id === undefined) { id = opCount++; dense.set(r, id); }
      opIndexOf.set(i, id);
    }
  }

  const totals = Array.from({ length: opCount }, () => 0);
  const proven = Array.from({ length: opCount }, () => 0);
  const hasGroupProven = producers.every(g => typeof g.proven_n === "number");
  const hasProven = colProven !== undefined && (n === 0 || hasGroupProven);
  for (let i = 0; i < n; i++) {
    const id = opIndexOf.get(i)!;
    totals[id] += producers[i].n;
    if (hasProven) proven[id] += producers[i].proven_n ?? 0;
  }

  // map raw partial_pairs (which reference server `op` indices when present, else dense operator indices)
  const rawToDense = new Map<number, number>();
  if (hasServerOp) {
    for (let i = 0; i < n; i++) rawToDense.set(producers[i].op!, opIndexOf.get(i)!);
  } else {
    for (let id = 0; id < opCount; id++) rawToDense.set(id, id);
  }

  const uf = Array.from({ length: opCount }, (_, i) => i);
  const findOp = (x: number): number => {
    let r = x;
    while (uf[r] !== r) r = uf[r];
    let y = x;
    while (uf[y] !== r) { const nx = uf[y]; uf[y] = r; y = nx; }
    return r;
  };
  let partialPairCount = 0;
  if (partialPairs && partialPairs.length > 0) {
    const seen = new Set<string>();
    for (const [ra, rb] of partialPairs) {
      const a = rawToDense.get(ra), b = rawToDense.get(rb);
      if (a === undefined || b === undefined || a === b) continue;
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      if (seen.has(key)) continue;
      seen.add(key);
      partialPairCount++;
      const fa = findOp(a), fb = findOp(b);
      if (fa !== fb) {
        if (fa < fb) uf[fb] = fa;
        else uf[fa] = fb;
      }
    }
  }

  const compTot = new Map<number, number>();
  const compProv = new Map<number, number>();
  for (let id = 0; id < opCount; id++) {
    const r = findOp(id);
    compTot.set(r, (compTot.get(r) ?? 0) + totals[id]);
    compProv.set(r, (compProv.get(r) ?? 0) + proven[id]);
  }
  return {
    totals,
    proven,
    partialTotals: [...compTot.values()],
    partialProven: [...compProv.values()],
    hasProven,
    partialPairCount,
  };
}

/** Most concentrated placement of `movable` extra blocks onto `base` units: all with the largest unit, or one hidden unit. */
function worstConcentrated(base: readonly number[], movable: number, tot: number, num: number, den: number): number | null {
  if (movable <= 0) return fewestAbove(base, tot, num, den)?.k ?? null;
  const nonZero = base.filter(n => n > 0);
  const candidates: number[] = [];
  if (nonZero.length > 0) {
    let maxIdx = 0;
    for (let i = 1; i < nonZero.length; i++) if (nonZero[i] > nonZero[maxIdx]) maxIdx = i;
    const joined = [...nonZero];
    joined[maxIdx] += movable;
    const r = fewestAbove(joined, tot, num, den);
    if (r) candidates.push(r.k);
  }
  const hidden = fewestAbove([...nonZero, movable], tot, num, den);
  if (hidden) candidates.push(hidden.k);
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

function thresholdFor(
  ops: OperatorUnits,
  miners: readonly number[],
  siteUnplaced: readonly number[],
  moved: number,
  minerBuilt: number,
  tot: number,
  num: number,
  den: number,
): ThresholdCoalition {
  const fixed = [...ops.totals, ...miners];
  const partialFixed = [...ops.partialTotals, ...miners];

  const site = fewestAbove([...fixed, ...siteUnplaced], tot, num, den);
  const onesMoved = Array.from({ length: moved }, () => 1);
  const unplacedHi = fewestAbove([...fixed, ...onesMoved], tot, num, den)?.k ?? null;
  const unplacedLo = moved > 0 ? worstConcentrated(fixed, moved, tot, num, den) : (site?.k ?? null);
  const partialLo = fewestAbove([...partialFixed, ...siteUnplaced], tot, num, den)?.k ?? null;
  const combinedLo = worstConcentrated(partialFixed, moved, tot, num, den);

  const loCandidates = [site?.k, unplacedLo, partialLo, combinedLo].filter((x): x is number => x !== null && x !== undefined);
  const hiCandidates = [site?.k, unplacedHi].filter((x): x is number => x !== null && x !== undefined);

  let provenLo: number | null = null;
  let provenHi: number | null = null;
  if (ops.hasProven && tot > 0) {
    const provenSum = ops.proven.reduce((s, n) => s + n, 0);
    const unproven = Math.max(0, tot - provenSum - minerBuilt);
    provenLo = worstConcentrated([...ops.partialProven, ...miners], unproven, tot, num, den);
    provenHi = fewestAbove([...ops.proven, ...miners, ...Array.from({ length: unproven }, () => 1)], tot, num, den)?.k ?? null;
  }

  const k = site?.k ?? null;
  const topMinusOne = site && site.k > 1 ? site.topMinusOne : 0;
  const marginBlocks = site && site.k > 1 ? site.margin : null;
  const marginPct = site && site.k > 1 && tot > 0
    ? Math.max(0, (num / den) * 100 - (site.topMinusOne / tot) * 100)
    : null;

  return {
    k,
    lo: loCandidates.length ? Math.min(...loCandidates) : null,
    hi: hiCandidates.length ? Math.max(...hiCandidates) : null,
    unplacedLo,
    unplacedHi,
    partialLo,
    provenLo,
    provenHi,
    top: site?.top ?? 0,
    topMinusOne,
    marginBlocks,
    marginPct,
  };
}

/** One epoch column's operator-level coalition counts (> 1/3 and > 1/2), error bands, and coverage (rules above). */
export function coalition(
  col: Pick<GroupColumn, "tot" | "groups" | "proven" | "tiebreak" | "by_name" | "partial_pairs">,
): Coalition {
  const producers: TemplateGroup[] = [];
  const miners: number[] = [];
  let notCollected = 0, unidentified = 0, several = 0, minerBuilt = 0;
  const siteUnplaced: number[] = [];
  for (const g of col.groups) {
    if (g.kind === "producer") {
      if (g.n > 0) producers.push(g);
    } else if (g.kind === "miner") {
      minerBuilt += g.n;
      miners.push(...minerUnits(g));
    } else if (g.name === UNIDENTIFIED) {
      unidentified += g.n;
      for (let i = 0; i < g.n; i++) siteUnplaced.push(1);
    } else if (g.name === SEVERAL_PROVIDERS) {
      several += g.n;
      for (let i = 0; i < g.n; i++) siteUnplaced.push(1);
    } else {
      // not on our feeds: one unit per pool (`via`), any blocks it doesn't list one each
      notCollected += g.n;
      const listed = g.name === NOT_ON_FEEDS ? g.via.map(([, n]) => n) : [g.n];
      siteUnplaced.push(...listed);
      const rest = g.n - listed.reduce((s, n) => s + n, 0);
      for (let i = 0; i < rest; i++) siteUnplaced.push(1);
    }
  }
  const tot = col.tot;
  const moved = notCollected + unidentified + several;
  const ops = buildOperatorUnits(producers, col.partial_pairs, col.proven);
  const k50 = thresholdFor(ops, miners, siteUnplaced, moved, minerBuilt, tot, 1, 2);
  const k33 = thresholdFor(ops, miners, siteUnplaced, moved, minerBuilt, tot, 1, 3);

  const hasCoverage = col.proven !== undefined;
  return {
    k: k50.k,
    lo: k50.lo,
    hi: k50.hi,
    tot,
    top: k50.top,
    k50,
    k33,
    operators: ops.totals.length,
    partialPairs: ops.partialPairCount,
    proven: hasCoverage ? col.proven! : null,
    tiebreak: hasCoverage ? (col.tiebreak ?? 0) : null,
    byName: hasCoverage ? (col.by_name ?? 0) : null,
    notCollected,
    unidentified,
    several,
    minerBuilt,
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

/** "3", or "2–3" when unplaced blocks or partially sharing pairs could move the count. */
export function countText(c: Pick<ThresholdCoalition, "k" | "lo" | "hi">): string {
  if (c.k === null) return "–";
  const lo = c.lo ?? c.k, hi = c.hi ?? c.k;
  return lo === hi ? String(c.k) : `${lo}–${hi}`;
}

/**
 * Top `k - 1` share and distance to the threshold, e.g. "top 2: 46.1% (3.9% from 50%)";
 * null when `k` is null or `<= 1` (one unit already exceeds the threshold).
 */
export function marginText(
  t: Pick<ThresholdCoalition, "k" | "topMinusOne" | "marginBlocks" | "marginPct">,
  tot: number,
  pctLabel: string,
): string | null {
  if (t.k === null || t.k <= 1 || tot <= 0) return null;
  const share = (t.topMinusOne / tot) * 100;
  const gap = t.marginPct ?? 0;
  if (gap < 0.05 && t.marginBlocks !== null) {
    return `top ${t.k - 1}: ${share.toFixed(1)}% (${t.marginBlocks} ${t.marginBlocks === 1 ? "block" : "blocks"} from >${pctLabel})`;
  }
  return `top ${t.k - 1}: ${share.toFixed(1)}% (${gap.toFixed(1)}% from ${pctLabel})`;
}

/** Plain-words explanation of why a threshold's range is firm or wide, for tooltips. */
export function rangeReason(
  t: Pick<ThresholdCoalition, "k" | "lo" | "hi" | "unplacedLo" | "unplacedHi" | "partialLo">,
  partialPairs: number,
): string {
  if (t.k === null) return "";
  if (t.lo === t.hi) {
    return partialPairs > 0
      ? "Unplaced blocks and partially sharing pairs do not move this count."
      : "Unplaced blocks do not move this count, wherever they belong.";
  }
  const byUnplaced = t.unplacedLo !== t.k || t.unplacedHi !== t.k;
  const byPartial = t.partialLo !== null && t.partialLo < t.k;
  if (byUnplaced && byPartial) {
    return `Range ${t.lo}–${t.hi} reflects both unplaced blocks (${t.unplacedLo}–${t.unplacedHi}) and ${partialPairs} partially sharing operator ${partialPairs === 1 ? "pair" : "pairs"} (${t.partialLo} if acting together).`;
  }
  if (byPartial) {
    return `Point count ${t.k}; ${partialPairs} partially sharing operator ${partialPairs === 1 ? "pair" : "pairs"} would lower it to ${t.partialLo} if acting as one decision unit.`;
  }
  return `Unplaced blocks could move the count from ${t.lo} (all with the largest) to ${t.hi} (each its own unit).`;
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
