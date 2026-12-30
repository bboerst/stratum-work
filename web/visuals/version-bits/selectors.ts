import {
  CLASS_META,
  EPOCH_BLOCKS,
  SPECIAL_ROLLED_VALUES,
  TOTAL_ROLLED_VALUES,
  UNKNOWN_POOL,
  addCounts,
  emptyCounts,
  measuredCount,
  rangeEpochLimit,
  specialCount,
  type ClassCounts,
  type VersionBitClass,
  type VersionBitsEpoch,
  type VersionBitsRange,
} from "@/lib/versionBits";

// Pure data shaping for /v/version-bits: unit-tested in __tests__/, no React or DOM here.

export type VersionBitsSort = "special" | "blocks" | "boundary" | "top4" | "single_low";

/** Minimum blocks in the newest epoch before it becomes the default selection (1 day = 144 blocks). */
export const DEFAULT_EPOCH_MIN_BLOCKS = 144;

/** Mid-lightness colour-blind-friendly palette (Okabe-Ito derived) readable on both light and dark themes. */
export const CLASS_COLORS: Record<VersionBitClass, string> = {
  boundary: "#3b82c4",
  top4: "#e69f00",
  single_low: "#009e73",
  other: "currentColor",
};

export const OTHER_FILL_OPACITY = 0.14;
export const MISSING_FILL_OPACITY = 0.06;

export const EXPECTED_SPECIAL_PCT = (SPECIAL_ROLLED_VALUES / TOTAL_ROLLED_VALUES) * 100;

export interface ClassShares {
  boundary: number;
  top4: number;
  single_low: number;
  other: number;
  special: number;
}

export interface PoolClassRow {
  key: string;
  label: string;
  isRollup: boolean;
  isNetwork: boolean;
  /** Individual pools combined into this row when `isRollup` is true. */
  rolledPools: { pool: string; blocks: number }[];
  blocks: number;
  measured: number;
  missing_version: number;
  counts: ClassCounts;
  shares: ClassShares;
}

export interface EpochTrendPoint {
  epoch: number;
  first_height: number;
  last_height: number;
  min_height: number;
  max_height: number;
  first_time_ms: number;
  last_time_ms: number;
  complete: boolean;
  blocks: number;
  measured: number;
  missing_version: number;
  /** True when filtering to a pool that mined 0 blocks in this epoch (drawn as an explicit gap, never 0%). */
  gap: boolean;
  counts: ClassCounts;
  shares: ClassShares;
}

const fmtInt = (n: number) => n.toLocaleString("en-US");

export function computeShares(counts: ClassCounts): ClassShares {
  const m = measuredCount(counts);
  if (m <= 0) return { boundary: 0, top4: 0, single_low: 0, other: 0, special: 0 };
  return {
    boundary: counts.boundary / m,
    top4: counts.top4 / m,
    single_low: counts.single_low / m,
    other: counts.other / m,
    special: specialCount(counts) / m,
  };
}

export function fmtPct(fraction: number, decimals = 1): string {
  const pct = fraction * 100;
  if (pct === 0) return "0%";
  if (pct < 0.05) return "<0.1%";
  return `${pct.toFixed(decimals)}%`;
}

export function sliceEpochs(epochs: readonly VersionBitsEpoch[], range: VersionBitsRange): VersionBitsEpoch[] {
  const limit = rangeEpochLimit(range);
  if (limit === null || epochs.length <= limit) return [...epochs];
  return epochs.slice(-limit);
}

/**
 * Default selected epoch: the newest epoch once it has at least 144 blocks (one day), else the latest full epoch
 * before it, falling back to the newest available epoch. Matches /providers and /v/cooperate.
 */
export function defaultVersionBitsEpoch(epochs: readonly VersionBitsEpoch[]): VersionBitsEpoch | null {
  if (epochs.length === 0) return null;
  const last = epochs[epochs.length - 1];
  if (last.blocks >= DEFAULT_EPOCH_MIN_BLOCKS || epochs.length === 1) return last;
  for (let i = epochs.length - 2; i >= 0; i--) {
    if (epochs[i].complete) return epochs[i];
  }
  return epochs[epochs.length - 2];
}

function sortMetric(row: PoolClassRow, sort: VersionBitsSort): number {
  if (sort === "blocks") return row.blocks;
  if (sort === "boundary") return row.shares.boundary;
  if (sort === "top4") return row.shares.top4;
  if (sort === "single_low") return row.shares.single_low;
  return row.shares.special;
}

/**
 * Per-pool rows for one 2,016-block epoch, plus an explicit "Smaller pools" rollup row (so no pool is silently
 * dropped) and a separate network-wide "All blocks" row (always rendered second, below per-pool rows).
 */
export function buildEpochPoolRows(
  epoch: VersionBitsEpoch,
  sort: VersionBitsSort,
  minBlocks: number,
): { rows: PoolClassRow[]; allBlocks: PoolClassRow; unidentifiedBlocks: number } {
  const major: PoolClassRow[] = [];
  const smallerCounts = emptyCounts();
  let smallerBlocks = 0;
  let smallerMissing = 0;
  const rolledPools: { pool: string; blocks: number }[] = [];
  let unidentifiedBlocks = 0;

  for (const p of epoch.pools) {
    if (p.pool === UNKNOWN_POOL) unidentifiedBlocks += p.blocks;
    if (p.blocks >= minBlocks) {
      major.push({
        key: p.pool,
        label: p.pool,
        isRollup: false,
        isNetwork: false,
        rolledPools: [],
        blocks: p.blocks,
        measured: measuredCount(p.counts),
        missing_version: p.missing_version,
        counts: { ...p.counts },
        shares: computeShares(p.counts),
      });
    } else {
      smallerBlocks += p.blocks;
      smallerMissing += p.missing_version;
      addCounts(smallerCounts, p.counts);
      rolledPools.push({ pool: p.pool, blocks: p.blocks });
    }
  }

  major.sort((a, b) => {
    const diff = sortMetric(b, sort) - sortMetric(a, sort);
    if (Math.abs(diff) > 1e-12) return diff;
    if (b.blocks !== a.blocks) return b.blocks - a.blocks;
    return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
  });

  const rows = [...major];
  if (smallerBlocks > 0) {
    rolledPools.sort((a, b) => b.blocks - a.blocks || (a.pool < b.pool ? -1 : 1));
    rows.push({
      key: "__smaller__",
      label: `Smaller pools (<${minBlocks})`,
      isRollup: true,
      isNetwork: false,
      rolledPools,
      blocks: smallerBlocks,
      measured: measuredCount(smallerCounts),
      missing_version: smallerMissing,
      counts: smallerCounts,
      shares: computeShares(smallerCounts),
    });
  }

  const allBlocks: PoolClassRow = {
    key: "__all__",
    label: "All blocks",
    isRollup: false,
    isNetwork: true,
    rolledPools: [],
    blocks: epoch.blocks,
    measured: measuredCount(epoch.counts),
    missing_version: epoch.missing_version,
    counts: { ...epoch.counts },
    shares: computeShares(epoch.counts),
  };

  return { rows, allBlocks, unidentifiedBlocks };
}

/**
 * Per-epoch trend series over the chosen range, either across all active-chain blocks or filtered to one clicked
 * pool. When filtered to a pool, epochs where that pool mined 0 blocks are marked `gap: true` rather than 0%.
 */
export function buildEpochTrend(
  epochs: readonly VersionBitsEpoch[],
  selectedPool: string | null,
): EpochTrendPoint[] {
  return epochs.map((ep) => {
    if (selectedPool === null) {
      return {
        epoch: ep.epoch,
        first_height: ep.first_height,
        last_height: ep.last_height,
        min_height: ep.min_height,
        max_height: ep.max_height,
        first_time_ms: ep.first_time_ms,
        last_time_ms: ep.last_time_ms,
        complete: ep.complete,
        blocks: ep.blocks,
        measured: measuredCount(ep.counts),
        missing_version: ep.missing_version,
        gap: false,
        counts: { ...ep.counts },
        shares: computeShares(ep.counts),
      };
    }
    const found = ep.pools.find((p) => p.pool === selectedPool);
    if (!found || found.blocks === 0) {
      return {
        epoch: ep.epoch,
        first_height: ep.first_height,
        last_height: ep.last_height,
        min_height: ep.min_height,
        max_height: ep.max_height,
        first_time_ms: ep.first_time_ms,
        last_time_ms: ep.last_time_ms,
        complete: ep.complete,
        blocks: 0,
        measured: 0,
        missing_version: 0,
        gap: true,
        counts: emptyCounts(),
        shares: computeShares(emptyCounts()),
      };
    }
    return {
      epoch: ep.epoch,
      first_height: ep.first_height,
      last_height: ep.last_height,
      min_height: ep.min_height,
      max_height: ep.max_height,
      first_time_ms: ep.first_time_ms,
      last_time_ms: ep.last_time_ms,
      complete: ep.complete,
      blocks: found.blocks,
      measured: measuredCount(found.counts),
      missing_version: found.missing_version,
      gap: false,
      counts: { ...found.counts },
      shares: computeShares(found.counts),
    };
  });
}

/** Format UTC date range strictly for hover tooltips (never axis ticks). */
export function formatUtcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function formatEpochDates(firstMs: number, lastMs: number): string {
  const a = formatUtcDate(firstMs);
  const b = formatUtcDate(lastMs);
  return a === b ? `${a} UTC` : `${a} to ${b} UTC`;
}

export function formatEpochHeights(ep: Pick<VersionBitsEpoch, "first_height" | "last_height">): string {
  return `${fmtInt(ep.first_height)}–${fmtInt(ep.last_height)}`;
}

export function epochOptionLabel(ep: VersionBitsEpoch): string {
  const range = formatEpochHeights(ep);
  return ep.complete
    ? `Epoch ${ep.epoch} · ${range}`
    : `Epoch ${ep.epoch} · ${range} (${fmtInt(ep.blocks)}/${fmtInt(EPOCH_BLOCKS)})`;
}

export function classSegmentTooltip(row: PoolClassRow, cls: VersionBitClass, ep: VersionBitsEpoch): string {
  const meta = CLASS_META[cls];
  const count = row.counts[cls];
  const share = row.shares[cls];
  const lines = [
    `${row.label} · ${meta.label} (${meta.maskDescription})`,
    `${fmtInt(count)} of ${fmtInt(row.measured)} versioned blocks (${fmtPct(share)})`,
    `Uniform random chance: ${meta.expectedPct < 0.1 ? `${meta.expectedPct.toFixed(4)}%` : `${meta.expectedPct.toFixed(2)}%`} (${fmtInt(meta.valueCount)} of ${fmtInt(TOTAL_ROLLED_VALUES)} values)`,
    `Epoch ${ep.epoch} · blocks ${formatEpochHeights(ep)} (${formatEpochDates(ep.first_time_ms, ep.last_time_ms)})`,
  ];
  if (row.missing_version > 0) {
    lines.push(`Missing version header: ${fmtInt(row.missing_version)} blocks`);
  }
  lines.push("Pattern in header nVersion bits 13–28 only; does not identify hardware or firmware.");
  return lines.join("\n");
}

export function poolRowTooltip(row: PoolClassRow, ep: VersionBitsEpoch): string {
  const lines = [
    `${row.label} · Epoch ${ep.epoch} (${formatEpochDates(ep.first_time_ms, ep.last_time_ms)})`,
    `${fmtInt(row.blocks)} blocks (${fmtInt(specialCount(row.counts))} in 31 exact values = ${fmtPct(row.shares.special)}; chance ${EXPECTED_SPECIAL_PCT.toFixed(2)}%)`,
    `Boundary: ${fmtInt(row.counts.boundary)} (${fmtPct(row.shares.boundary)}) · Top 4 bits: ${fmtInt(row.counts.top4)} (${fmtPct(row.shares.top4)}) · Single low bit: ${fmtInt(row.counts.single_low)} (${fmtPct(row.shares.single_low)}) · Other: ${fmtInt(row.counts.other)} (${fmtPct(row.shares.other)})`,
  ];
  if (row.missing_version > 0) {
    lines.push(`Without stored version: ${fmtInt(row.missing_version)} blocks`);
  }
  if (row.isRollup && row.rolledPools.length > 0) {
    const listed = row.rolledPools.slice(0, 8).map((p) => `${p.pool} (${fmtInt(p.blocks)})`).join(", ");
    const extra = row.rolledPools.length > 8 ? `, +${row.rolledPools.length - 8} more` : "";
    lines.push(`Includes ${row.rolledPools.length} pools: ${listed}${extra}`);
  } else if (!row.isNetwork) {
    lines.push("Click row to view this pool across epochs below.");
  }
  return lines.join("\n");
}

export function epochBarTooltip(pt: EpochTrendPoint, selectedPool: string | null): string {
  const scope = selectedPool ?? "All blocks";
  const header = `Epoch ${pt.epoch} · blocks ${formatEpochHeights(pt)} (${formatEpochDates(pt.first_time_ms, pt.last_time_ms)})`;
  if (pt.gap) {
    return `${scope} · ${header}\n0 blocks mined in this epoch (gap).`;
  }
  const partialNote = pt.complete ? "" : ` (partial epoch: ${fmtInt(pt.min_height)}–${fmtInt(pt.max_height)})`;
  const lines = [
    `${scope} · ${header}${partialNote}`,
    `${fmtInt(pt.blocks)} blocks · 31 exact values: ${fmtInt(specialCount(pt.counts))} (${fmtPct(pt.shares.special)})`,
    `Boundary: ${fmtInt(pt.counts.boundary)} (${fmtPct(pt.shares.boundary)}) · Top 4 bits: ${fmtInt(pt.counts.top4)} (${fmtPct(pt.shares.top4)}) · Single low bit: ${fmtInt(pt.counts.single_low)} (${fmtPct(pt.shares.single_low)}) · Other: ${fmtInt(pt.counts.other)} (${fmtPct(pt.shares.other)})`,
  ];
  if (pt.missing_version > 0) {
    lines.push(`Without stored version: ${fmtInt(pt.missing_version)} blocks`);
  }
  lines.push("Click column to inspect pools in this epoch.");
  return lines.join("\n");
}

/** Pick evenly spaced epoch tick indices for the X-axis so labels never overlap at any width. */
export function trendTickIndices(count: number, maxTicks: number): number[] {
  if (count <= 0) return [];
  if (count === 1) return [0];
  const limit = Math.max(2, maxTicks);
  if (count <= limit) return Array.from({ length: count }, (_, i) => i);
  const step = Math.ceil((count - 1) / (limit - 1));
  const out: number[] = [];
  for (let i = 0; i < count; i += step) out.push(i);
  if (out[out.length - 1] !== count - 1) {
    if (count - 1 - out[out.length - 1] < Math.max(1, Math.floor(step / 2))) {
      out[out.length - 1] = count - 1;
    } else {
      out.push(count - 1);
    }
  }
  return out;
}
