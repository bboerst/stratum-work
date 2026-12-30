/**
 * Rolled BIP320 version-bit classes per pool per 2,016-block difficulty epoch (/v/version-bits, /api/version-bits;
 * docs/methodology.md, "Rolled version-bit classes"). Pure, unit-tested in lib/__tests__/versionBits.test.ts.
 *
 * Miners rolling BIP320 general-purpose version bits vary the 16-bit field r = (nVersion >>> 13) & 0xffff.
 * Four mutually exclusive classes partition all 65,536 possible 16-bit values:
 *   boundary    r in {0x0000, 0x0007, 0xfff8, 0xffff}                  (4 values,  0.0061% uniform chance)
 *   top4        r = k * 4096 for k = 1..15  ((r & 0x0fff) === 0, r>0)  (15 values, 0.0229% uniform chance)
 *   single_low  r = 1 << i  for i = 0..11   (power of two < 0x1000)    (12 values, 0.0183% uniform chance)
 *   other       all remaining 65,505 values                            (65,505,   99.9527% uniform chance)
 *
 * Together the three named classes cover 31 of 65,536 values (~0.047% uniform chance). What produces each class
 * (hardware, firmware, stratum software) is untested: this module measures version-bit patterns only.
 */

export const EPOCH_BLOCKS = 2016;
export const TOTAL_ROLLED_VALUES = 65_536;
export const SPECIAL_ROLLED_VALUES = 31;

export const VERSION_BIT_CLASSES = ["boundary", "top4", "single_low", "other"] as const;
export type VersionBitClass = (typeof VERSION_BIT_CLASSES)[number];

export const SPECIAL_BIT_CLASSES = ["boundary", "top4", "single_low"] as const;
export type SpecialBitClass = (typeof SPECIAL_BIT_CLASSES)[number];

export const VERSION_BITS_RANGES = ["6e", "26e", "all"] as const;
export type VersionBitsRange = (typeof VERSION_BITS_RANGES)[number];
export const DEFAULT_VERSION_BITS_RANGE: VersionBitsRange = "all";

export const UNKNOWN_POOL = "Unknown";

export interface ClassMeta {
  key: VersionBitClass;
  label: string;
  shortLabel: string;
  maskDescription: string;
  valueCount: number;
  expectedPct: number;
}

export const CLASS_META: Record<VersionBitClass, ClassMeta> = {
  boundary: {
    key: "boundary",
    label: "Boundary masks",
    shortLabel: "Boundary",
    maskDescription: "r ∈ {0x0000, 0x0007, 0xfff8, 0xffff}",
    valueCount: 4,
    expectedPct: (4 / TOTAL_ROLLED_VALUES) * 100,
  },
  top4: {
    key: "top4",
    label: "Top 4 bits only",
    shortLabel: "Top 4 bits",
    maskDescription: "r = k · 4096 (k = 1–15)",
    valueCount: 15,
    expectedPct: (15 / TOTAL_ROLLED_VALUES) * 100,
  },
  single_low: {
    key: "single_low",
    label: "Single low bit",
    shortLabel: "Single low bit",
    maskDescription: "r = 2^i (i = 0–11)",
    valueCount: 12,
    expectedPct: (12 / TOTAL_ROLLED_VALUES) * 100,
  },
  other: {
    key: "other",
    label: "Other values",
    shortLabel: "Other",
    maskDescription: "Remaining 65,505 rolled values",
    valueCount: 65_505,
    expectedPct: (65_505 / TOTAL_ROLLED_VALUES) * 100,
  },
};

export interface ClassCounts {
  boundary: number;
  top4: number;
  single_low: number;
  other: number;
}

/** One SQL-aggregated row for a single (epoch, pool) pair from blocks_best. */
export interface VersionBitsPoolEpochRow {
  epoch: number;
  pool: string;
  blocks: number;
  min_height: number;
  max_height: number;
  first_time_ms: number;
  last_time_ms: number;
  missing_version: number;
  boundary: number;
  top4: number;
  single_low: number;
}

/** A raw active-chain block row (used by aggregateBlockVersions for unit tests and cross-checks). */
export interface RawBlockVersionRow {
  height: number;
  version: number | null | undefined;
  pool: string | null | undefined;
  time_ms: number;
}

export interface PoolEpochCounts {
  pool: string;
  blocks: number;
  missing_version: number;
  counts: ClassCounts;
}

export interface VersionBitsEpoch {
  epoch: number;
  first_height: number;
  last_height: number;
  min_height: number;
  max_height: number;
  first_time_ms: number;
  last_time_ms: number;
  blocks: number;
  complete: boolean;
  missing_version: number;
  counts: ClassCounts;
  pools: PoolEpochCounts[];
}

export interface VersionBitsResponse {
  range: VersionBitsRange;
  tip_height: number;
  from_height: number;
  to_height: number;
  total_blocks: number;
  missing_version: number;
  unidentified_blocks: number;
  counts: ClassCounts;
  epochs: VersionBitsEpoch[];
  generated_at: number;
}

export function isVersionBitsRange(v: string | null | undefined): v is VersionBitsRange {
  return v !== null && v !== undefined && (VERSION_BITS_RANGES as readonly string[]).includes(v);
}

/** Extract the 16 BIP320 rolled bits (bits 13..28) using an unsigned 32-bit shift. */
export function rolledBits(version: number): number {
  return (version >>> 13) & 0xffff;
}

/** Classify a 16-bit BIP320 rolled value r in [0, 0xffff] into one of four disjoint classes. */
export function classifyRolledBits(r: number): VersionBitClass {
  const v = r & 0xffff;
  if (v === 0x0000 || v === 0x0007 || v === 0xfff8 || v === 0xffff) return "boundary";
  if (v !== 0 && (v & 0x0fff) === 0) return "top4";
  if (v > 0 && v < 0x1000 && (v & (v - 1)) === 0) return "single_low";
  return "other";
}

/** Classify a block header nVersion integer, returning null when missing or non-finite. */
export function classifyVersion(version: number | null | undefined): VersionBitClass | null {
  if (version === null || version === undefined || !Number.isFinite(version)) return null;
  return classifyRolledBits(rolledBits(version));
}

export function emptyCounts(): ClassCounts {
  return { boundary: 0, top4: 0, single_low: 0, other: 0 };
}

export function specialCount(c: ClassCounts): number {
  return c.boundary + c.top4 + c.single_low;
}

export function measuredCount(c: ClassCounts): number {
  return c.boundary + c.top4 + c.single_low + c.other;
}

export function addCounts(target: ClassCounts, add: ClassCounts): void {
  target.boundary += add.boundary;
  target.top4 += add.top4;
  target.single_low += add.single_low;
  target.other += add.other;
}

function normalizePoolName(pool: string | null | undefined): string {
  const trimmed = typeof pool === "string" ? pool.trim() : "";
  return trimmed.length > 0 ? trimmed : UNKNOWN_POOL;
}

/** Aggregate raw active-chain block rows into the same per-(epoch, pool) rows the database query returns. */
export function aggregateBlockVersions(rows: readonly RawBlockVersionRow[]): VersionBitsPoolEpochRow[] {
  const acc = new Map<string, VersionBitsPoolEpochRow>();
  for (const row of rows) {
    const epoch = Math.floor(row.height / EPOCH_BLOCKS);
    const pool = normalizePoolName(row.pool);
    const key = `${epoch}\u0000${pool}`;
    let entry = acc.get(key);
    if (!entry) {
      entry = {
        epoch,
        pool,
        blocks: 0,
        min_height: row.height,
        max_height: row.height,
        first_time_ms: row.time_ms,
        last_time_ms: row.time_ms,
        missing_version: 0,
        boundary: 0,
        top4: 0,
        single_low: 0,
      };
      acc.set(key, entry);
    }
    entry.blocks += 1;
    if (row.height < entry.min_height) entry.min_height = row.height;
    if (row.height > entry.max_height) entry.max_height = row.height;
    if (row.time_ms < entry.first_time_ms) entry.first_time_ms = row.time_ms;
    if (row.time_ms > entry.last_time_ms) entry.last_time_ms = row.time_ms;
    const cls = classifyVersion(row.version);
    if (cls === null) entry.missing_version += 1;
    else if (cls === "boundary") entry.boundary += 1;
    else if (cls === "top4") entry.top4 += 1;
    else if (cls === "single_low") entry.single_low += 1;
  }
  return [...acc.values()].sort((a, b) => a.epoch - b.epoch || (a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : 0));
}

export function rangeEpochLimit(range: VersionBitsRange): number | null {
  if (range === "6e") return 6;
  if (range === "26e") return 26;
  return null;
}

const byPoolOrder = (a: PoolEpochCounts, b: PoolEpochCounts) =>
  b.blocks - a.blocks || (a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : 0);

/** Assemble the API payload from per-(epoch, pool) rows, sliced to the requested range. */
export function deriveVersionBits(
  rows: readonly VersionBitsPoolEpochRow[],
  range: VersionBitsRange = DEFAULT_VERSION_BITS_RANGE,
  nowMs: number = Date.now(),
): VersionBitsResponse | null {
  if (rows.length === 0) return null;

  const byEpoch = new Map<number, VersionBitsEpoch>();
  for (const r of rows) {
    if (r.blocks <= 0) continue;
    let ep = byEpoch.get(r.epoch);
    if (!ep) {
      ep = {
        epoch: r.epoch,
        first_height: r.epoch * EPOCH_BLOCKS,
        last_height: (r.epoch + 1) * EPOCH_BLOCKS - 1,
        min_height: r.min_height,
        max_height: r.max_height,
        first_time_ms: r.first_time_ms,
        last_time_ms: r.last_time_ms,
        blocks: 0,
        complete: false,
        missing_version: 0,
        counts: emptyCounts(),
        pools: [],
      };
      byEpoch.set(r.epoch, ep);
    }
    const other = Math.max(0, r.blocks - r.missing_version - r.boundary - r.top4 - r.single_low);
    const counts: ClassCounts = {
      boundary: r.boundary,
      top4: r.top4,
      single_low: r.single_low,
      other,
    };
    const poolName = normalizePoolName(r.pool);
    const existingPool = ep.pools.find((p) => p.pool === poolName);
    if (existingPool) {
      existingPool.blocks += r.blocks;
      existingPool.missing_version += r.missing_version;
      addCounts(existingPool.counts, counts);
    } else {
      ep.pools.push({
        pool: poolName,
        blocks: r.blocks,
        missing_version: r.missing_version,
        counts,
      });
    }
    ep.blocks += r.blocks;
    ep.missing_version += r.missing_version;
    addCounts(ep.counts, counts);
    if (r.min_height < ep.min_height) ep.min_height = r.min_height;
    if (r.max_height > ep.max_height) ep.max_height = r.max_height;
    if (r.first_time_ms < ep.first_time_ms) ep.first_time_ms = r.first_time_ms;
    if (r.last_time_ms > ep.last_time_ms) ep.last_time_ms = r.last_time_ms;
  }

  const allEpochs = [...byEpoch.values()].sort((a, b) => a.epoch - b.epoch);
  if (allEpochs.length === 0) return null;

  for (const ep of allEpochs) {
    ep.complete = ep.blocks === EPOCH_BLOCKS;
    ep.pools.sort(byPoolOrder);
  }

  const tipHeight = allEpochs[allEpochs.length - 1].max_height;
  const limit = rangeEpochLimit(range);
  const epochs = limit !== null && allEpochs.length > limit ? allEpochs.slice(-limit) : allEpochs;

  const totals = emptyCounts();
  let totalBlocks = 0;
  let missingVersion = 0;
  let unidentifiedBlocks = 0;
  for (const ep of epochs) {
    totalBlocks += ep.blocks;
    missingVersion += ep.missing_version;
    addCounts(totals, ep.counts);
    for (const p of ep.pools) {
      if (p.pool === UNKNOWN_POOL) unidentifiedBlocks += p.blocks;
    }
  }

  return {
    range,
    tip_height: tipHeight,
    from_height: epochs[0].min_height,
    to_height: epochs[epochs.length - 1].max_height,
    total_blocks: totalBlocks,
    missing_version: missingVersion,
    unidentified_blocks: unidentifiedBlocks,
    counts: totals,
    epochs,
    generated_at: nowMs,
  };
}
