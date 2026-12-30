/**
 * Unit tests for web/lib/versionBits.ts: exhaustive BIP320 rolled-bit classification over all 65,536 values,
 * signed/high-bit nVersion edge cases, epoch aggregation, range slicing, and coverage accounting.
 * Synthetic pool names only (public repository).
 */
import { describe, expect, it } from "vitest";
import {
  CLASS_META,
  EPOCH_BLOCKS,
  SPECIAL_ROLLED_VALUES,
  TOTAL_ROLLED_VALUES,
  UNKNOWN_POOL,
  aggregateBlockVersions,
  classifyRolledBits,
  classifyVersion,
  deriveVersionBits,
  isVersionBitsRange,
  rolledBits,
  specialCount,
  type RawBlockVersionRow,
  type VersionBitsPoolEpochRow,
} from "../versionBits";

const mkVersion = (r: number, topBits = 0x2000_0000, lowBits = 0) =>
  ((topBits >>> 0) | ((r & 0xffff) << 13) | (lowBits & 0x1fff)) >>> 0;

describe("BIP320 rolled-bit classification", () => {
  it("partitions all 65,536 possible 16-bit rolled values into exact disjoint classes (4 + 15 + 12 + 65,505)", () => {
    const counts = { boundary: 0, top4: 0, single_low: 0, other: 0 };
    const seenBoundary: number[] = [];
    const seenTop4: number[] = [];
    const seenSingleLow: number[] = [];

    for (let r = 0; r < TOTAL_ROLLED_VALUES; r++) {
      const cls = classifyRolledBits(r);
      counts[cls] += 1;
      if (cls === "boundary") seenBoundary.push(r);
      else if (cls === "top4") seenTop4.push(r);
      else if (cls === "single_low") seenSingleLow.push(r);
    }

    expect(counts).toEqual({ boundary: 4, top4: 15, single_low: 12, other: 65_505 });
    expect(counts.boundary + counts.top4 + counts.single_low).toBe(SPECIAL_ROLLED_VALUES);
    expect(counts.boundary + counts.top4 + counts.single_low + counts.other).toBe(TOTAL_ROLLED_VALUES);

    expect(seenBoundary).toEqual([0x0000, 0x0007, 0xfff8, 0xffff]);
    expect(seenTop4).toEqual(Array.from({ length: 15 }, (_, idx) => (idx + 1) * 4096));
    expect(seenSingleLow).toEqual(Array.from({ length: 12 }, (_, i) => 1 << i));

    // Verify metadata matches exact counts
    expect(CLASS_META.boundary.valueCount).toBe(4);
    expect(CLASS_META.top4.valueCount).toBe(15);
    expect(CLASS_META.single_low.valueCount).toBe(12);
    expect(CLASS_META.other.valueCount).toBe(65_505);
  });

  it("extracts bits 13..28 with unsigned shift for standard, high-bit unsigned, and negative signed 32-bit nVersion", () => {
    // Standard BIP9 base 0x20000000 with rolled value 0x0000 -> boundary
    expect(rolledBits(0x2000_0000)).toBe(0x0000);
    expect(classifyVersion(0x2000_0000)).toBe("boundary");

    // Low bits 0..12 and high bits 29..31 do not affect r
    expect(rolledBits(mkVersion(0x0007, 0x2000_0000, 0x1fff))).toBe(0x0007);
    expect(classifyVersion(mkVersion(0x0007, 0xe000_0000, 0x0abc))).toBe("boundary");
    expect(rolledBits(mkVersion(0xfff8, 0x0000_0000, 0x0004))).toBe(0xfff8);
    expect(classifyVersion(mkVersion(0xfff8, 0x8000_0000, 0x0004))).toBe("boundary");

    // High-bit unsigned 32-bit nVersion (bit 31 set, >= 2^31)
    expect(rolledBits(0x8000_0000)).toBe(0x0000);
    expect(classifyVersion(0x8000_0000)).toBe("boundary");
    expect(rolledBits(0xffff_ffff)).toBe(0xffff);
    expect(classifyVersion(0xffff_ffff)).toBe("boundary");
    expect(rolledBits(0x8000_2000)).toBe(0x0001);
    expect(classifyVersion(0x8000_2000)).toBe("single_low");
    expect(rolledBits(0xa200_0000)).toBe(0x1000);
    expect(classifyVersion(0xa200_0000)).toBe("top4");

    // Signed 32-bit negative representations of the same bit patterns (must match unsigned shift)
    expect(rolledBits(-2_147_483_648)).toBe(0x0000); // -0x80000000
    expect(classifyVersion(-2_147_483_648)).toBe("boundary");
    expect(rolledBits(-1)).toBe(0xffff); // 0xffffffff
    expect(classifyVersion(-1)).toBe("boundary");
    expect(rolledBits(-2_147_475_456)).toBe(0x0001); // 0x80002000 as signed int32
    expect(classifyVersion(-2_147_475_456)).toBe("single_low");
    expect(rolledBits(-1_577_058_304)).toBe(0x1000); // 0xa2000000 as signed int32
    expect(classifyVersion(-1_577_058_304)).toBe("top4");

    // Nearby non-class values stay in "other"
    expect(classifyRolledBits(0x0003)).toBe("other"); // two low bits
    expect(classifyRolledBits(0x0006)).toBe("other");
    expect(classifyRolledBits(0x0009)).toBe("other");
    expect(classifyRolledBits(0x1001)).toBe("other"); // top4 + low bit
    expect(classifyRolledBits(0xfff7)).toBe("other");
    expect(classifyRolledBits(0xfffe)).toBe("other");

    // Null / undefined / NaN / Infinity return null
    expect(classifyVersion(null)).toBeNull();
    expect(classifyVersion(undefined)).toBeNull();
    expect(classifyVersion(Number.NaN)).toBeNull();
    expect(classifyVersion(Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe("aggregateBlockVersions & deriveVersionBits", () => {
  it("aggregates raw blocks per 2,016-block epoch and pool, preserving unidentified and missing-version counts", () => {
    const e1 = 480;
    const e2 = 481;
    const t0 = Date.UTC(2026, 10, 1, 0, 0, 0);
    const raw: RawBlockVersionRow[] = [
      { height: e1 * EPOCH_BLOCKS + 0, version: mkVersion(0x0000), pool: "Pool A", time_ms: t0 },
      { height: e1 * EPOCH_BLOCKS + 1, version: mkVersion(0x3000), pool: "Pool A", time_ms: t0 + 600_000 },
      { height: e1 * EPOCH_BLOCKS + 2, version: mkVersion(0x0010), pool: "Pool A", time_ms: t0 + 1_200_000 },
      { height: e1 * EPOCH_BLOCKS + 3, version: mkVersion(0x1234), pool: "Pool A", time_ms: t0 + 1_800_000 },
      { height: e1 * EPOCH_BLOCKS + 4, version: null, pool: "Pool B", time_ms: t0 + 2_400_000 },
      { height: e1 * EPOCH_BLOCKS + 5, version: mkVersion(0xffff), pool: null, time_ms: t0 + 3_000_000 },
      { height: e2 * EPOCH_BLOCKS + 0, version: mkVersion(0x0007), pool: "Pool B", time_ms: t0 + 10_000_000 },
      { height: e2 * EPOCH_BLOCKS + 1, version: mkVersion(0x4321), pool: "  ", time_ms: t0 + 10_600_000 },
    ];

    const rows = aggregateBlockVersions(raw);
    const out = deriveVersionBits(rows, "all", 123_456);
    expect(out).not.toBeNull();
    expect(out!.generated_at).toBe(123_456);
    expect(out!.tip_height).toBe(e2 * EPOCH_BLOCKS + 1);
    expect(out!.from_height).toBe(e1 * EPOCH_BLOCKS);
    expect(out!.to_height).toBe(e2 * EPOCH_BLOCKS + 1);
    expect(out!.total_blocks).toBe(8);
    expect(out!.missing_version).toBe(1);
    expect(out!.unidentified_blocks).toBe(2);
    expect(out!.counts).toEqual({ boundary: 3, top4: 1, single_low: 1, other: 2 });
    expect(specialCount(out!.counts)).toBe(5);

    expect(out!.epochs).toHaveLength(2);
    const ep1 = out!.epochs[0];
    expect(ep1.epoch).toBe(e1);
    expect(ep1.complete).toBe(false);
    expect(ep1.blocks).toBe(6);
    expect(ep1.missing_version).toBe(1);
    expect(ep1.counts).toEqual({ boundary: 2, top4: 1, single_low: 1, other: 1 });
    expect(ep1.pools.map((p) => p.pool)).toEqual(["Pool A", "Pool B", UNKNOWN_POOL]);
    expect(ep1.pools[0]).toEqual({
      pool: "Pool A",
      blocks: 4,
      missing_version: 0,
      counts: { boundary: 1, top4: 1, single_low: 1, other: 1 },
    });
    expect(ep1.pools[1]).toEqual({
      pool: "Pool B",
      blocks: 1,
      missing_version: 1,
      counts: { boundary: 0, top4: 0, single_low: 0, other: 0 },
    });
  });

  it("slices ranges (6e, 26e, all) and marks complete 2,016-block epochs", () => {
    const rows: VersionBitsPoolEpochRow[] = [];
    for (let ep = 450; ep < 480; ep++) {
      rows.push({
        epoch: ep,
        pool: "Pool A",
        blocks: EPOCH_BLOCKS,
        min_height: ep * EPOCH_BLOCKS,
        max_height: (ep + 1) * EPOCH_BLOCKS - 1,
        first_time_ms: ep * 1_000_000,
        last_time_ms: ep * 1_000_000 + 500_000,
        missing_version: 0,
        boundary: 200,
        top4: 200,
        single_low: 100,
      });
    }

    const r6 = deriveVersionBits(rows, "6e")!;
    expect(r6.epochs).toHaveLength(6);
    expect(r6.epochs[0].epoch).toBe(474);
    expect(r6.epochs[5].epoch).toBe(479);
    expect(r6.epochs.every((e) => e.complete)).toBe(true);
    expect(r6.total_blocks).toBe(6 * EPOCH_BLOCKS);

    const r26 = deriveVersionBits(rows, "26e")!;
    expect(r26.epochs).toHaveLength(26);
    expect(r26.epochs[0].epoch).toBe(454);

    const rAll = deriveVersionBits(rows, "all")!;
    expect(rAll.epochs).toHaveLength(30);
    expect(rAll.epochs[0].epoch).toBe(450);
  });

  it("returns null on empty input and validates range strings", () => {
    expect(deriveVersionBits([], "all")).toBeNull();
    expect(isVersionBitsRange("6e")).toBe(true);
    expect(isVersionBitsRange("26e")).toBe(true);
    expect(isVersionBitsRange("all")).toBe(true);
    expect(isVersionBitsRange("144")).toBe(false);
    expect(isVersionBitsRange(null)).toBe(false);
  });
});
