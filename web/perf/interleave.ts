// Run order and aggregation for the perf harness (run.ts). Pure, so it can be unit-tested without a browser.
//
// When two builds are compared, one process measures both, alternating run by run within each page, so runner drift
// (a noisy neighbour, thermal or frequency changes, minutes apart) lands on both sides instead of all on one.

import type { PageMetrics } from "./report";

export type Side = "primary" | "compare";

export interface ShardSpec {
  /** 1-based shard index (`1 <= index <= total`). */
  index: number;
  /** Total number of shards (`>= 1`). */
  total: number;
}

/** Parse a `--shard <i>/<n>` flag (1-based `1 <= i <= n`). */
export function parseShard(spec: string): ShardSpec {
  const m = /^(\d+)\/(\d+)$/.exec(spec.trim());
  if (!m) throw new Error(`--shard must be <i>/<n> (e.g. 1/4), got ${JSON.stringify(spec)}`);
  const index = Number(m[1]);
  const total = Number(m[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || total < 1 || index < 1 || index > total) {
    throw new Error(`--shard must satisfy 1 <= i <= n with n >= 1, got ${JSON.stringify(spec)}`);
  }
  return { index, total };
}

/**
 * Partition `pages` across `shard.total` shards, returning the slice for 1-based `shard.index`.
 * Round-robin (`i % total === index - 1`) spreads heavier early pages across different shards while covering
 * every page exactly once across shards `1..total`.
 */
export function shardPages(pages: readonly string[], shard: ShardSpec): string[] {
  if (
    !Number.isSafeInteger(shard.index) ||
    !Number.isSafeInteger(shard.total) ||
    shard.total < 1 ||
    shard.index < 1 ||
    shard.index > shard.total
  ) {
    throw new Error(`invalid shard ${shard.index}/${shard.total}`);
  }
  return pages.filter((_, i) => i % shard.total === shard.index - 1);
}

export interface Step {
  path: string;
  round: number;
  side: Side;
}

/**
 * The measurement order. Per page, round by round; with a compare target each round measures both sides, and which
 * goes first alternates (compare, primary | primary, compare | compare, primary …: ABBA). Alternating cancels the
 * order effect (whatever the first run of a pair gets: a warmer cache, a quieter or busier moment) and, with an even
 * number of runs, a linear drift across the page exactly; with an odd number the leftover is one run's worth of drift,
 * which the median absorbs. Pages stay contiguous so a page's two sides are always measured minutes, not passes, apart.
 */
export function schedule(pages: string[], runs: number, compare: boolean): Step[] {
  const steps: Step[] = [];
  for (const path of pages) {
    for (let round = 0; round < runs; round++) {
      const pair: Side[] = !compare ? ["primary"] : round % 2 === 0 ? ["compare", "primary"] : ["primary", "compare"];
      for (const side of pair) steps.push({ path, round, side });
    }
  }
  return steps;
}

export const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
};

/** Per-metric median over a page's runs. */
export function aggregate(runs: PageMetrics[]): PageMetrics {
  if (!runs.length) throw new Error("no runs to aggregate");
  return Object.fromEntries(
    (Object.keys(runs[0]) as (keyof PageMetrics)[]).flatMap((k) => {
      const xs = runs.map((r) => r[k]).filter((v): v is number => typeof v === "number");
      return xs.length ? [[k, median(xs)]] : [];
    })
  ) as unknown as PageMetrics;
}
