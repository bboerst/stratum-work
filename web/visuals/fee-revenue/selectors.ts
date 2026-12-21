import type { FeeRevenue, ProviderFees } from "@/lib/feeRevenue";

// Pure data shaping for Fee revenue: unit-tested in __tests__/, no React or DOM here.

export type Unit = "pct" | "sats";

export interface FeeDot { height: number; value: number; clipped: -1 | 0 | 1; delta_sats: number; delta_pct: number | null; age_ms: number }
export interface FeeRow {
  name: string;
  feeds: string[];
  pools: string[];
  n: number;
  /** Median, 10th and 90th percentile in the chosen unit (null: no value in that unit). */
  median: number | null;
  p10: number | null;
  p90: number | null;
  dots: FeeDot[];
}

function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const i = (sorted.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

const pick = (p: { delta_sats: number; delta_pct: number | null }, unit: Unit) => (unit === "pct" ? p.delta_pct : p.delta_sats);

/**
 * Rows in the chosen unit and the x domain: symmetric around 0 (the median provider), wide enough for the 2nd to 98th
 * percentile of every value shown, so one stale template doesn't squash the rest; values beyond it are drawn at the edge
 * and marked as clipped (`clipped`). Rows keep the API's order (highest median % first).
 */
export function feeRows(data: FeeRevenue, unit: Unit): { rows: FeeRow[]; domain: [number, number] } {
  const all: number[] = [];
  const base = data.providers.map((p: ProviderFees) => {
    const values = (p.points ?? []).map(pt => ({ pt, v: pick(pt, unit) })).filter((x): x is { pt: typeof x.pt; v: number } => x.v !== null);
    const sorted = values.map(x => x.v).sort((a, b) => a - b);
    // without per-block points (long windows) the API's quantiles are the % ones; sats has the median only
    const median = sorted.length ? quantile(sorted, 0.5) : unit === "pct" ? p.median_pct : p.median_sats;
    const p10 = sorted.length ? quantile(sorted, 0.1) : unit === "pct" ? p.p10_pct : null;
    const p90 = sorted.length ? quantile(sorted, 0.9) : unit === "pct" ? p.p90_pct : null;
    all.push(...sorted, ...[median, p10, p90].filter((x): x is number => x !== null));
    return { p, values, median, p10, p90 };
  });
  const s = all.sort((a, b) => a - b);
  const reach = Math.max(Math.abs(quantile(s, 0.02) ?? 0), Math.abs(quantile(s, 0.98) ?? 0), unit === "pct" ? 1 : 1000);
  const domain: [number, number] = [-reach, reach];
  const rows = base.map(({ p, values, median, p10, p90 }) => ({
    name: p.name, feeds: p.feeds, pools: p.pools, n: p.n, median, p10, p90,
    dots: values.map(({ pt, v }) => ({
      height: pt.height, delta_sats: pt.delta_sats, delta_pct: pt.delta_pct, age_ms: pt.age_ms,
      value: Math.max(-reach, Math.min(reach, v)), clipped: (v > reach ? 1 : v < -reach ? -1 : 0) as -1 | 0 | 1,
    })),
  }));
  return { rows, domain };
}

export function fmtDelta(v: number, unit: Unit): string {
  const sign = v > 0 ? "+" : v < 0 ? "−" : "±";
  const a = Math.abs(v);
  if (unit === "pct") return `${sign}${a >= 10 ? a.toFixed(0) : a.toFixed(1)}%`;
  return `${sign}${a >= 1e6 ? `${(a / 1e6).toFixed(2)}M` : a >= 1e3 ? `${Math.round(a / 1e3)}k` : Math.round(a)} sats`;
}
