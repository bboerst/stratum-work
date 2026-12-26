/**
 * Pure data shaping and calculations for /v/cooperate:
 *   - Selects difficulty epochs from /api/template-providers (all complete epochs plus the current epoch when it has
 *     at least 144 blocks; falls back to available epochs on small datasets).
 *   - Groups producer TemplateGroups into operator units using the exact same rule as web/lib/cooperate.ts (server
 *     `op` index when present, else union-find on shared identified payers excluding unidentified and marketplace
 *     payers).
 *   - Computes the Bitcoin whitepaper Poisson attacker-catchup confirmation count for 99.9% safety (P < 0.001) in
 *     log-space so large confirmation counts never underflow.
 *   - Evaluates a chosen coalition's share, margin to half, tipping chips, and explicit epoch coverage.
 */

import {
  EPOCH_BLOCKS,
  coalition,
  columnFirst,
  isComplete,
  type Coalition,
} from "@/lib/cooperate";
import { CURRENT_MIN_BLOCKS, epochDates, pct } from "@/lib/providersPage";
import {
  NOT_ON_FEEDS,
  SEVERAL_PROVIDERS,
  UNIDENTIFIED,
  isExcludedOperatorPayer,
  type GroupColumn,
  type TemplateGroup,
  type TemplateProviders,
} from "@/lib/templateProviders";

export const CONFIRMATIONS_TARGET_P = 0.001; // 99.9% safety
export const CONFIRMATIONS_CAP = 10_000;

export type ConfirmationResult =
  | { kind: "exact"; z: number }
  | { kind: "capped"; cap: number }
  | { kind: "never" };

export interface OperatorPoolShare {
  name: string;
  blocks: number;
}

export interface OperatorUnit {
  /** Stable identifier within the epoch. */
  id: string;
  /** Canonical operator index (server `op` when present, else dense 0-based index). */
  opIndex: number;
  /** Display label (lead pool, plus "+N" when the unit pays or covers additional identified pools). */
  name: string;
  /** Lead pool name used for consistent colour assignment across the site. */
  leadPool: string;
  /** Total active-chain blocks credited to this operator unit in the epoch. */
  blocks: number;
  /** Blocks proven by a unique exact transaction-set match (null when provenance metadata is absent). */
  provenBlocks: number | null;
  /** Fraction of all epoch blocks (0..1). */
  share: number;
  /** Underlying template-provider groups merged into this operator unit, largest first. */
  groups: TemplateGroup[];
  /** Block counts per pool inside this operator unit, largest first. */
  pools: OperatorPoolShare[];
  /** Sorted unique identified pools paid by this operator unit's nodes. */
  payers: string[];
  /** Sorted unique collector feeds served by this operator unit. */
  feeds: string[];
  /** True when multiple template-provider groups were joined by shared payout pool. */
  multiGroup: boolean;
  /** IDs of other operator units paired with this one via partial mined-block cross-matches. */
  partialPartnerIds: string[];
}

export interface EpochCoverage {
  totalBlocks: number;
  placedOperatorBlocks: number;
  minerBuiltBlocks: number;
  notOnFeedsBlocks: number;
  unidentifiedBlocks: number;
  severalProvidersBlocks: number;
  otherUnplacedBlocks: number;
  unplacedBlocks: number;
  /** Pools in "not on our feeds", most blocks first. */
  notOnFeedsVia: readonly [string, number][];
  /** Pools miner-built blocks were mined through, most blocks first. */
  minerVia: readonly [string, number][];
  provenBlocks: number | null;
  tiebreakBlocks: number | null;
  byNameBlocks: number | null;
  partialPairsCount: number;
}

export interface CooperateEpoch {
  first: number;
  last: number;
  epochNumber: number;
  complete: boolean;
  blocks: number;
  /** Bitcoin-time label for selectors (no calendar dates). */
  label: string;
  /** Short Bitcoin-time block span ("blocks 977,760–979,775" or with "so far"). */
  shortRange: string;
  /** Calendar date span from the API title, for hovers only ("" if absent). */
  dates: string;
  operators: OperatorUnit[];
  coverage: EpochCoverage;
  summary: Coalition;
}

export interface CoalitionEvaluation {
  chosenOperators: OperatorUnit[];
  chosenCount: number;
  chosenBlocks: number;
  totalBlocks: number;
  /** Fraction of total epoch blocks (0..1). */
  chosenShare: number;
  /** Smallest integer block count strictly greater than half (2 * n > totalBlocks). */
  strictHalfBlocks: number;
  /** Extra blocks needed to strictly exceed half (<= 0 when already strictly past half). */
  blocksShortOfHalf: number;
  /** True when chosenBlocks * 2 === totalBlocks (exactly 50.0%, 1 block short of >1/2). */
  exactlyAtHalf: boolean;
  /** True when chosenBlocks * 2 > totalBlocks. */
  pastHalf: boolean;
  /** Blocks above floor(totalBlocks / 2) when pastHalf is true (0 otherwise). */
  pastHalfBy: number;
  /** True when chosenBlocks * 3 > totalBlocks. */
  pastOneThird: boolean;
  /** Bitcoin whitepaper confirmations for 99.9% safety assuming template builders direct the hashrate. */
  confirmations: ConfirmationResult;
  /** IDs of unselected operators that individually tip the coalition strictly past half. */
  tippingIds: ReadonlySet<string>;
}

const fmtInt = (n: number) => n.toLocaleString("en-US");
const isUnknownPool = (name: string) => {
  const low = name.trim().toLowerCase();
  return !low || low === UNIDENTIFIED || low === "unknown";
};
const stripExtraSuffix = (name: string) => name.replace(/\s+\+\d+$/, "").trim();

// --- whitepaper Poisson attacker-catchup confirmations --------------------------------------------------------------

const logFactorials: number[] = [0];

function ensureLogFactorials(maxN: number): void {
  for (let k = logFactorials.length; k <= maxN; k++) {
    logFactorials.push(logFactorials[k - 1] + Math.log(k));
  }
}

/**
 * Satoshi whitepaper Section 11 exact attacker-catchup probability from `z` confirmations when the attacker controls
 * fraction `q` of total hashrate (`p = 1 - q`):
 *
 *   P(z, q) = 1 - sum_{k=0}^{z} (lambda^k * e^-lambda / k!) * (1 - (q / p)^(z - k)),   lambda = z * q / p
 *
 * Evaluated in log-space so large `lambda` (e.g. `q` near 0.5) never underflows `Math.exp(-lambda)` to zero.
 */
export function attackerCatchupProbability(q: number, z: number): number {
  if (!Number.isFinite(q) || q <= 0) return 0;
  if (q >= 0.5) return 1;
  if (z <= 0) return 1;
  const p = 1 - q;
  const ratio = q / p;
  const lambda = z * ratio;
  const logLambda = Math.log(lambda);
  const logRatio = Math.log(ratio);
  ensureLogFactorials(z);
  let complement = 0;
  for (let k = 0; k <= z; k++) {
    const logPmf = k * logLambda - lambda - logFactorials[k];
    if (logPmf < -700) continue;
    const pmf = Math.exp(logPmf);
    const diff = z - k;
    const powLog = diff * logRatio;
    const pow = powLog < -700 ? 0 : Math.exp(powLog);
    complement += pmf * (1 - pow);
  }
  return Math.max(0, Math.min(1, 1 - complement));
}

/**
 * Minimum integer confirmations `z` for `attackerCatchupProbability(q, z) < target` (default 0.001 = 99.9% safety):
 *   - `q <= 0` -> `{ kind: "exact", z: 0 }`
 *   - `q >= 0.5` -> `{ kind: "never" }`
 *   - `0 < q < 0.5` -> binary search in `[1, cap]`; returns `{ kind: "capped", cap }` if even `cap` confirmations do
 *     not reach `target`.
 */
export function whitepaperConfirmations(
  q: number,
  options: { target?: number; cap?: number } = {},
): ConfirmationResult {
  const target = options.target ?? CONFIRMATIONS_TARGET_P;
  const cap = options.cap ?? CONFIRMATIONS_CAP;
  if (!Number.isFinite(q) || q <= 0) return { kind: "exact", z: 0 };
  if (q >= 0.5) return { kind: "never" };
  if (attackerCatchupProbability(q, cap) >= target) return { kind: "capped", cap };
  let lo = 1;
  let hi = cap;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (attackerCatchupProbability(q, mid) < target) hi = mid;
    else lo = mid + 1;
  }
  return { kind: "exact", z: lo };
}

/** Format a ConfirmationResult for display ("0", "11", "340", ">10,000", or "never"). */
export function formatConfirmations(res: ConfirmationResult): string {
  if (res.kind === "never") return "never";
  if (res.kind === "capped") return `>${fmtInt(res.cap)}`;
  return fmtInt(res.z);
}

// --- operator grouping (exact parity with web/lib/cooperate.ts) -----------------------------------------------------

/**
 * Group producer `TemplateGroup`s into operator units, matching web/lib/cooperate.ts:
 *   - When every producer group carries a server-derived `op` index, group by `op`.
 *   - Otherwise, union-find producer groups sharing any identified payer (excluding unidentified and marketplace
 *     payers via `isExcludedOperatorPayer`).
 */
export function groupOperators(col: GroupColumn): OperatorUnit[] {
  const producers = col.groups.filter((g) => g.kind === "producer" && g.n > 0);
  const n = producers.length;
  if (n === 0) return [];

  const hasServerOp = producers.every((g) => typeof g.op === "number");
  const opIndexOf = new Map<number, number>(); // producer array idx -> dense id
  const rawOpOfDense = new Map<number, number>();
  let opCount = 0;

  if (hasServerOp) {
    const dense = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      const raw = producers[i].op!;
      let id = dense.get(raw);
      if (id === undefined) {
        id = opCount++;
        dense.set(raw, id);
        rawOpOfDense.set(id, raw);
      }
      opIndexOf.set(i, id);
    }
  } else {
    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (x: number): number => {
      let r = x;
      while (parent[r] !== r) r = parent[r];
      let y = x;
      while (parent[y] !== r) {
        const nx = parent[y];
        parent[y] = r;
        y = nx;
      }
      return r;
    };
    const byPayer = new Map<string, number[]>();
    for (let i = 0; i < n; i++) {
      for (const payer of producers[i].payers) {
        if (isExcludedOperatorPayer(payer)) continue;
        const key = payer.trim().toLowerCase();
        let list = byPayer.get(key);
        if (!list) {
          list = [];
          byPayer.set(key, list);
        }
        list.push(i);
      }
    }
    for (const idxs of byPayer.values()) {
      for (let k = 1; k < idxs.length; k++) {
        const ra = find(idxs[0]);
        const rb = find(idxs[k]);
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
      if (id === undefined) {
        id = opCount++;
        dense.set(r, id);
        rawOpOfDense.set(id, id);
      }
      opIndexOf.set(i, id);
    }
  }

  const membersByDense: TemplateGroup[][] = Array.from({ length: opCount }, () => []);
  for (let i = 0; i < n; i++) {
    membersByDense[opIndexOf.get(i)!].push(producers[i]);
  }

  const hasGroupProven = col.proven !== undefined && producers.every((g) => typeof g.proven_n === "number");

  // Map raw partial_pairs (which reference server `op` indices when present, else dense indices) to dense ids.
  const rawToDense = new Map<number, number>();
  for (let id = 0; id < opCount; id++) rawToDense.set(rawOpOfDense.get(id)!, id);
  const partialNeighbors = Array.from({ length: opCount }, () => new Set<number>());
  if (col.partial_pairs) {
    for (const [ra, rb] of col.partial_pairs) {
      const a = rawToDense.get(ra);
      const b = rawToDense.get(rb);
      if (a === undefined || b === undefined || a === b) continue;
      partialNeighbors[a].add(b);
      partialNeighbors[b].add(a);
    }
  }

  const idOfDense = (denseId: number) => `op-${rawOpOfDense.get(denseId)!}`;

  const units: OperatorUnit[] = [];
  for (let denseId = 0; denseId < opCount; denseId++) {
    const groups = [...membersByDense[denseId]].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
    const blocks = groups.reduce((s, g) => s + g.n, 0);
    const provenBlocks = hasGroupProven ? groups.reduce((s, g) => s + (g.proven_n ?? 0), 0) : null;

    const poolCounts = new Map<string, number>();
    const payerSet = new Set<string>();
    const feedSet = new Set<string>();
    for (const g of groups) {
      for (const p of g.payers) payerSet.add(p);
      for (const f of g.feeds) feedSet.add(f);
      if (g.pool_n && g.pool_n.length === g.pools.length) {
        for (let i = 0; i < g.pools.length; i++) {
          const pname = g.pools[i];
          const count = g.pool_n[i];
          if (count > 0) poolCounts.set(pname, (poolCounts.get(pname) ?? 0) + count);
        }
      } else if (g.pools.length > 0) {
        // Fallback when pool_n is absent: attribute the group's blocks to its lead pool and list the others with 0.
        poolCounts.set(g.pools[0], (poolCounts.get(g.pools[0]) ?? 0) + g.n);
        for (let i = 1; i < g.pools.length; i++) {
          if (!poolCounts.has(g.pools[i])) poolCounts.set(g.pools[i], 0);
        }
      }
    }

    const pools: OperatorPoolShare[] = [...poolCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name, b]) => ({ name, blocks: b }));
    const payers = [...payerSet].sort((a, b) => a.localeCompare(b));
    const feeds = [...feedSet].sort((a, b) => a.localeCompare(b));
    const namedPools = pools.map((p) => p.name).filter((p) => !isUnknownPool(p));

    const leadPool =
      pools.find((p) => payerSet.has(p.name) && !isUnknownPool(p.name))?.name ??
      payers.find((p) => !isUnknownPool(p)) ??
      namedPools[0] ??
      feeds[0] ??
      stripExtraSuffix(groups[0].name);

    const otherPayers = payers.filter((p) => p !== leadPool && !isUnknownPool(p));
    const extraCount =
      otherPayers.length > 0
        ? otherPayers.length
        : namedPools.filter((p) => p !== leadPool).length;
    const name = extraCount > 0 ? `${leadPool} +${extraCount}` : leadPool;

    units.push({
      id: idOfDense(denseId),
      opIndex: rawOpOfDense.get(denseId)!,
      name,
      leadPool,
      blocks,
      provenBlocks,
      share: col.tot > 0 ? blocks / col.tot : 0,
      groups,
      pools,
      payers,
      feeds,
      multiGroup: groups.length > 1,
      partialPartnerIds: [...partialNeighbors[denseId]].map(idOfDense),
    });
  }

  return units.sort((a, b) => b.blocks - a.blocks || a.name.localeCompare(b.name));
}

// --- coverage & epoch shaping ---------------------------------------------------------------------------------------

export function epochCoverage(col: GroupColumn, summary: Coalition): EpochCoverage {
  let placedOperatorBlocks = 0;
  let minerBuiltBlocks = 0;
  let notOnFeedsBlocks = 0;
  let unidentifiedBlocks = 0;
  let severalProvidersBlocks = 0;
  let otherUnplacedBlocks = 0;
  let notOnFeedsVia: readonly [string, number][] = [];
  let minerVia: readonly [string, number][] = [];

  for (const g of col.groups) {
    if (g.kind === "producer") {
      placedOperatorBlocks += g.n;
    } else if (g.kind === "miner") {
      minerBuiltBlocks += g.n;
      if (g.via.length > 0) minerVia = g.via;
    } else if (g.name === NOT_ON_FEEDS) {
      notOnFeedsBlocks += g.n;
      if (g.via.length > 0) notOnFeedsVia = g.via;
    } else if (g.name === UNIDENTIFIED) {
      unidentifiedBlocks += g.n;
    } else if (g.name === SEVERAL_PROVIDERS) {
      severalProvidersBlocks += g.n;
    } else {
      otherUnplacedBlocks += g.n;
    }
  }

  return {
    totalBlocks: col.tot,
    placedOperatorBlocks,
    minerBuiltBlocks,
    notOnFeedsBlocks,
    unidentifiedBlocks,
    severalProvidersBlocks,
    otherUnplacedBlocks,
    unplacedBlocks: notOnFeedsBlocks + unidentifiedBlocks + severalProvidersBlocks + otherUnplacedBlocks,
    notOnFeedsVia,
    minerVia,
    provenBlocks: summary.proven,
    tiebreakBlocks: summary.tiebreak,
    byNameBlocks: summary.byName,
    partialPairsCount: summary.partialPairs,
  };
}

function buildEpoch(col: GroupColumn, tipHeight: number | null): CooperateEpoch | null {
  const first = columnFirst(col);
  if (first === null || first % EPOCH_BLOCKS !== 0 || col.tot <= 0) return null;
  const complete = isComplete(col);
  const end = first + EPOCH_BLOCKS - 1;
  const last = complete ? end : Math.min(end, tipHeight ?? first + col.tot - 1);
  const epochNumber = Math.floor(first / EPOCH_BLOCKS);
  const shortRange = `blocks ${fmtInt(first)}–${fmtInt(last)}${complete ? "" : " (so far)"}`;
  const label = `Epoch ${fmtInt(epochNumber)} · ${fmtInt(first)}–${fmtInt(last)}${complete ? "" : " (so far)"}`;
  const summary = coalition(col);
  return {
    first,
    last,
    epochNumber,
    complete,
    blocks: col.tot,
    label,
    shortRange,
    dates: epochDates(col.title),
    operators: groupOperators(col),
    coverage: epochCoverage(col, summary),
    summary,
  };
}

/**
 * Selectable epochs from /api/template-providers, oldest first:
 *   - All complete difficulty epochs (`tot >= 2016`), plus the latest incomplete epoch if `tot >= 144` ("so far").
 *   - If no epoch meets either bar (e.g. a small/newly seeded deployment), returns all non-empty epoch columns so the
 *     visual stays usable.
 */
export function selectEpochs(data: Pick<TemplateProviders, "columns" | "tip_height">): CooperateEpoch[] {
  const parsed: CooperateEpoch[] = [];
  for (const col of data.columns) {
    const ep = buildEpoch(col, data.tip_height);
    if (ep) parsed.push(ep);
  }
  parsed.sort((a, b) => a.first - b.first);
  if (parsed.length === 0) return [];

  const newest = parsed[parsed.length - 1];
  const eligible = parsed.filter(
    (ep) => ep.complete || (ep === newest && ep.blocks >= CURRENT_MIN_BLOCKS),
  );
  return eligible.length > 0 ? eligible : parsed;
}

/**
 * Default epoch: the latest complete difficulty epoch (`tot >= 2016`), falling back to the latest available epoch if
 * none is complete yet.
 */
export function defaultCooperateEpoch(epochs: readonly CooperateEpoch[]): CooperateEpoch | null {
  for (let i = epochs.length - 1; i >= 0; i--) {
    if (epochs[i].complete) return epochs[i];
  }
  return epochs[epochs.length - 1] ?? null;
}

/** Default operator selection: the largest `min(2, operators.length)` operators. */
export function defaultSelectedIds(operators: readonly OperatorUnit[]): string[] {
  return operators.slice(0, Math.min(2, operators.length)).map((o) => o.id);
}

/** Evaluate the currently chosen coalition against 1/3, 1/2, tipping chips, and whitepaper 99.9% confirmations. */
export function evaluateCoalition(
  epoch: Pick<CooperateEpoch, "blocks" | "operators">,
  selectedIds: ReadonlySet<string>,
): CoalitionEvaluation {
  const chosenOperators = epoch.operators
    .filter((o) => selectedIds.has(o.id))
    .sort((a, b) => b.blocks - a.blocks || a.name.localeCompare(b.name));
  const chosenBlocks = chosenOperators.reduce((s, o) => s + o.blocks, 0);
  const totalBlocks = epoch.blocks;
  const chosenShare = totalBlocks > 0 ? chosenBlocks / totalBlocks : 0;
  const strictHalfBlocks = totalBlocks > 0 ? Math.floor(totalBlocks / 2) + 1 : 0;
  const blocksShortOfHalf = totalBlocks > 0 ? strictHalfBlocks - chosenBlocks : 0;
  const exactlyAtHalf = totalBlocks > 0 && chosenBlocks * 2 === totalBlocks;
  const pastHalf = totalBlocks > 0 && chosenBlocks * 2 > totalBlocks;
  const pastHalfBy = pastHalf ? chosenBlocks - Math.floor(totalBlocks / 2) : 0;
  const pastOneThird = totalBlocks > 0 && chosenBlocks * 3 > totalBlocks;
  const confirmations = whitepaperConfirmations(chosenShare);

  const tippingIds = new Set<string>();
  if (totalBlocks > 0 && !pastHalf) {
    for (const op of epoch.operators) {
      if (selectedIds.has(op.id)) continue;
      if (2 * (chosenBlocks + op.blocks) > totalBlocks) tippingIds.add(op.id);
    }
  }

  return {
    chosenOperators,
    chosenCount: chosenOperators.length,
    chosenBlocks,
    totalBlocks,
    chosenShare,
    strictHalfBlocks,
    blocksShortOfHalf,
    exactlyAtHalf,
    pastHalf,
    pastHalfBy,
    pastOneThird,
    confirmations,
    tippingIds,
  };
}

/** Pick dark or light text over a hex swatch using WCAG relative luminance so bar labels stay legible. */
export function contrastTextOnHex(hex: string): "#111111" | "#ffffff" {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return "#ffffff";
  const v = parseInt(m[1], 16);
  const chan = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const lum = 0.2126 * chan((v >> 16) & 0xff) + 0.7152 * chan((v >> 8) & 0xff) + 0.0722 * chan(v & 0xff);
  return lum > 0.42 ? "#111111" : "#ffffff";
}

/** Rich multi-line hover description for an operator unit (used on both SVG bar segments and chips). */
export function operatorTooltip(
  op: OperatorUnit,
  epoch: Pick<CooperateEpoch, "blocks" | "operators">,
  opts: { tipping?: boolean } = {},
): string {
  const lines = [
    `${op.name}: ${fmtInt(op.blocks)} of ${fmtInt(epoch.blocks)} blocks (${pct(op.blocks, epoch.blocks)})`,
  ];
  if (op.pools.length > 1 || (op.pools.length === 1 && op.pools[0].name !== op.name)) {
    const poolSummary = op.pools
      .map((p) => (p.blocks > 0 ? `${p.name} (${fmtInt(p.blocks)})` : p.name))
      .join(", ");
    lines.push(`Pools: ${poolSummary}`);
  }
  if (op.payers.length > 0) {
    lines.push(`Pools paid: ${op.payers.join(", ")}`);
  }
  if (op.feeds.length > 0) {
    lines.push(`Feeds: ${op.feeds.join(", ")}`);
  }
  if (op.multiGroup) {
    lines.push(`${op.groups.length} template providers joined into one modelled operator by shared pool payout.`);
  }
  if (op.provenBlocks !== null) {
    lines.push(
      `Exact-match proven: ${fmtInt(op.provenBlocks)} of ${fmtInt(op.blocks)} blocks (${pct(op.provenBlocks, op.blocks)})`,
    );
  }
  if (op.partialPartnerIds.length > 0) {
    const names = op.partialPartnerIds
      .map((id) => epoch.operators.find((o) => o.id === id)?.name)
      .filter((x): x is string => !!x);
    if (names.length > 0) {
      lines.push(`Partial block-set sharing below the 80% provider bar with: ${names.join(", ")}.`);
    }
  }
  if (opts.tipping) {
    lines.push("Adding this operator tips the chosen coalition past half.");
  }
  lines.push("Modelled operator unit; names are labels, never proof of ownership.");
  return lines.join("\n");
}
