/**
 * The live template table on the redesign's Home (#478): one row per pool paid (the pool a feed's templates pay, from
 * the share of blocks, lib/feedShares.ts; a feed paying no identified pool is a row of its own). Pure, unit-tested in
 * lib/__tests__/homeTable.test.ts; docs/methodology.md, "Share of blocks" and "Fees in a template".
 *
 *   share    the paid pool's share of the last 2,016 blocks (null: none known).
 *   tags     the distinct coinbase text tags its feeds write (coinbaseParser), in feed order.
 *   fees     the coinbase's outputs minus the block subsidy at the template's height, the highest of the row's feeds
 *            (the reward a miner of that pool would get, less the subsidy). Sats; null when no feed's outputs parse.
 *   latest   the newest receive time of its feeds' templates.
 */
import type { SortedRow } from "@/types/tableTypes";
import { templateTimeMs } from "@/lib/txFeeRates";
import { foreignPoolFromOutputs } from "@/lib/foreignCoinbase";
import type { PoolAddressMap } from "@/lib/poolAddresses";

export interface ForeignLiveExclusion {
  feed: string;
  paid: string;
}

/**
 * Filter live rows whose coinbase outputs pay an identified non-marketplace pool other than the feed's usual pool
 * (#502). Returns the kept rows plus each excluded feed and the pool its latest template paid so the UI can report
 * what was left out rather than dropping it silently. Extra connection rows are left untouched (poolRows skips them).
 */
export function filterForeignLiveRows(
  rows: readonly SortedRow[],
  usualPool: (feed: string) => string | null | undefined,
  poolAddresses: PoolAddressMap | null,
): { rows: SortedRow[]; excluded: ForeignLiveExclusion[] } {
  if (!poolAddresses) return { rows: [...rows], excluded: [] };
  const kept: SortedRow[] = [];
  const excluded: ForeignLiveExclusion[] = [];
  for (const r of rows) {
    if (r.connection) { kept.push(r); continue; }
    const paid = foreignPoolFromOutputs(r.coinbase_outputs, usualPool(r.pool_name), poolAddresses);
    if (paid !== null) {
      excluded.push({ feed: r.pool_name, paid });
      continue;
    }
    kept.push(r);
  }
  excluded.sort((a, b) => a.feed.localeCompare(b.feed, undefined, { sensitivity: "base" }));
  return { rows: kept, excluded };
}

/** Unadjusted collector arrival time in ms (`received_timestamp ?? raw_timestamp ?? timestamp`), matching ChangeFeed and
 * tip `latestAt` so Home's ages never disagree when latency adjustment is toggled; 0 when unreadable. */
export const arrivalMs = (
  r: Pick<SortedRow, "timestamp"> & Partial<Pick<SortedRow, "raw_timestamp" | "received_timestamp">>,
): number => templateTimeMs(r.received_timestamp) ?? templateTimeMs(r.raw_timestamp) ?? templateTimeMs(r.timestamp) ?? 0;

/** The block subsidy at a height, in sats. */
export const subsidyAt = (height: number) => (height >= 64 * 210_000 ? 0 : Math.floor(5_000_000_000 / 2 ** Math.floor(height / 210_000)));

/** A template's fees: what its coinbase pays beyond the subsidy, sats; null when its outputs don't parse. */
export function feesOf(r: Pick<SortedRow, "coinbaseOutputValue" | "height">): number | null {
  const v = r.coinbaseOutputValue;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v - subsidyAt(r.height) : null;
}

export interface PoolRow {
  pool: string;
  share: number | null;     // percent of blocks
  feeds: SortedRow[];       // by name
  tags: string[];
  fees: number | null;
  latest: number;
  /** Oldest positive receive time among this row's feeds (equals `latest` for a single-feed row; 0 if none). */
  oldest: number;
}

export type PoolSort = "share" | "latest";

/**
 * The rows (a pool's own extra connection rows, #321, are left out: one feed, one chip). `payer`: the pool a feed's
 * templates pay and that pool's blocks; `blocks`: the share window's blocks.
 */
export function poolRows(
  rows: readonly SortedRow[],
  payer: (feed: string) => { pool: string | null; blocks: number | null } | undefined,
  windowBlocks: number | null,
): PoolRow[] {
  const by = new Map<string, PoolRow>();
  for (const r of rows) {
    if (r.connection) continue;
    const p = payer(r.pool_name);
    const key = p?.pool ?? r.pool_name;
    let row = by.get(key);
    if (!row) {
      const share = p?.pool && p.blocks !== null && windowBlocks ? (p.blocks / windowBlocks) * 100 : null;
      by.set(key, (row = { pool: key, share, feeds: [], tags: [], fees: null, latest: 0, oldest: 0 }));
    }
    row.feeds.push(r);
  }
  for (const row of by.values()) {
    row.feeds.sort((a, b) => a.pool_name.localeCompare(b.pool_name, undefined, { sensitivity: "base" }));
    for (const f of row.feeds) {
      const tag = (f.coinbaseScriptASCII ?? "").trim();
      if (tag && !row.tags.includes(tag)) row.tags.push(tag);
      const fee = feesOf(f);
      if (fee !== null && (row.fees === null || fee > row.fees)) row.fees = fee;
      const t = arrivalMs(f);
      if (t > 0) {
        if (t > row.latest) row.latest = t;
        if (row.oldest === 0 || t < row.oldest) row.oldest = t;
      }
    }
  }
  return [...by.values()];
}

/** Display order: share of blocks (none last), or the newest template first; then the pool's name. */
export function sortPoolRows(rows: readonly PoolRow[], sort: PoolSort): PoolRow[] {
  const name = (a: PoolRow, b: PoolRow) => a.pool.localeCompare(b.pool, undefined, { sensitivity: "base" });
  return [...rows].sort(sort === "latest"
    ? (a, b) => b.latest - a.latest || name(a, b)
    : (a, b) => (b.share ?? -1) - (a.share ?? -1) || name(a, b));
}

/** Sats as BTC with 4 decimals ("0.0490"). */
export const btc4 = (sats: number) => (sats / 1e8).toFixed(4);

/** The "+" a fee rise shows, as the difference of the two displayed values (so never "+0.0000"); null if they didn't rise. */
export function feeRiseText(wasSats: number, nowSats: number): string | null {
  const steps = Math.round(Number(btc4(nowSats)) * 1e4) - Math.round(Number(btc4(wasSats)) * 1e4);
  return steps > 0 ? `+${btc4(steps * 1e4)}` : null;
}
