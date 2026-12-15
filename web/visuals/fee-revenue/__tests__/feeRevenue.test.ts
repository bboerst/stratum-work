import { describe, expect, it } from "vitest";
import type { FeeRevenue } from "@/lib/feeRevenue";
import { feeRows, fmtDelta } from "../selectors";

// synthetic providers only (public repository)
const pt = (height: number, delta_sats: number, delta_pct: number | null) => ({ height, delta_sats, delta_pct, age_ms: 1000 });
const data = (providers: FeeRevenue["providers"]): FeeRevenue => ({
  from_height: 1, to_height: 144, blocks: 144, heights_compared: 144, heights_skipped: 0, median_fees_sats: 1e6, ungrouped: 0, providers,
});
const prov = (name: string, points: ReturnType<typeof pt>[] | undefined, median_pct = 0) =>
  ({ name, feeds: [name.toLowerCase()], pools: [name], n: points?.length ?? 10, median_pct, p10_pct: median_pct - 1, p90_pct: median_pct + 1, median_sats: 0, points });

describe("feeRows", () => {
  it("quantiles from the dots, in the chosen unit", () => {
    const { rows } = feeRows(data([prov("Pool A", [pt(1, 100, 1), pt(2, 300, 3), pt(3, 200, 2)])]), "sats");
    expect(rows[0]).toMatchObject({ median: 200, n: 3 });
    expect(rows[0].dots.map(d => d.value)).toEqual([100, 300, 200]);
  });

  it("clips outliers to a symmetric domain and marks them", () => {
    const pts = Array.from({ length: 100 }, (_, i) => pt(i, 0, (i % 10) - 5));
    pts.push(pt(999, 0, -400));
    const { rows, domain } = feeRows(data([prov("Pool A", pts)]), "pct");
    expect(domain[0]).toBe(-domain[1]);
    expect(domain[1]).toBeLessThan(400);
    const out = rows[0].dots.find(d => d.height === 999)!;
    expect(out).toMatchObject({ clipped: -1, value: domain[0] });
  });

  it("without dots (a long window) uses the API's quantiles", () => {
    const { rows } = feeRows(data([prov("Pool A", undefined, 2.5)]), "pct");
    expect(rows[0]).toMatchObject({ median: 2.5, p10: 1.5, p90: 3.5, dots: [] });
  });

  it("formats differences", () => {
    expect(fmtDelta(3.14, "pct")).toBe("+3.1%");
    expect(fmtDelta(-12.4, "pct")).toBe("−12%");
    expect(fmtDelta(-53_311, "sats")).toBe("−53k sats");
    expect(fmtDelta(0, "sats")).toBe("±0 sats");
  });
});
