/**
 * The redesigned Block page (#459; mockup docs/design/redesign, Block): the data shaping behind its cards. Pure,
 * unit-tested in lib/__tests__/blockPage.test.ts. The page reads /api/height-digest (time to first template, empty
 * templates first, findings, coverage), /api/block-template-matches (the template that became the block) and the
 * height's templates (/api/mining-notify, through useTableData) for its template list.
 *
 * Time to first template (docs/methodology.md, "The Block page"): per feed, its first template at the height after the
 * earliest reliable feed's first template, and its first template with transactions; both receive times, not adjusted
 * for network delay, over every connection of the feed (the digest's first_ms and empty_ms). Only a feed we also hold a
 * template from at the height before is "reliable": for any other, our collector may have connected mid-height, so
 * its first template is only an upper bound and it isn't placed on the axis (#104).
 */
import type { DigestFeed, HeightDigest } from "./heightDigest";
import type { SortedRow } from "@/types/tableTypes";
import type { ColumnKey } from "@/components/redesign/liveColumns";
import { receivedMs, setKey } from "./liveTable";
import { templateTimeMs } from "./txFeeRates";

export const EPOCH_BLOCKS = 2016;

/** The difficulty epoch a height is in, and its position in it (1 … 2,016). */
export function epochOf(height: number): { epoch: number; block: number } {
  return { epoch: Math.floor(height / EPOCH_BLOCKS), block: (height % EPOCH_BLOCKS) + 1 };
}

// --- time to first template ------------------------------------------------------------------------------------------

export interface FirstTemplateRow {
  feed: string;
  /** Its first template, ms after the earliest reliable feed's first template. */
  firstMs: number;
  /** How long it sent only empty templates: 0 when its first template had transactions; null when it sent none with
   *  transactions at this height. */
  emptyMs: number | null;
  /** Its first template with transactions, ms after the same zero; null: none. */
  withTxMs: number | null;
  /** Its medians over the heights before (the digest's baseline), null when it has none. */
  usualFirstMs: number | null;
  usualEmptyMs: number | null;
  templates: number;
}

export interface FirstTemplates {
  /** Reliable feeds, by first template (then name). */
  rows: FirstTemplateRow[];
  /** Feeds whose collector may have connected mid-height (no template from them at the height before): not placed. */
  midHeight: string[];
}

export function firstTemplates(feeds: readonly DigestFeed[]): FirstTemplates {
  const rows: FirstTemplateRow[] = [];
  const midHeight: string[] = [];
  for (const f of feeds) {
    if (!f.reliable) { midHeight.push(f.feed); continue; }
    rows.push({
      feed: f.feed, firstMs: f.first_ms, emptyMs: f.empty_ms, withTxMs: f.empty_ms === null ? null : f.first_ms + f.empty_ms,
      usualFirstMs: f.base.first_ms, usualEmptyMs: f.base.empty_ms, templates: f.templates,
    });
  }
  rows.sort((a, b) => a.firstMs - b.firstMs || a.feed.localeCompare(b.feed));
  midHeight.sort((a, b) => a.localeCompare(b));
  return { rows, midHeight };
}

/** The time axis's left edge: two machines' clocks can differ by about this much (docs/methodology.md, "Clocks"). */
export const AXIS_MIN_MS = 10;

export interface LogAxis {
  topMs: number;
  ticks: number[];
  /** A time's position, 0–100 (%); at or under AXIS_MIN_MS it is the left edge. */
  x: (ms: number) => number;
}

/** A log time axis from AXIS_MIN_MS to the first 1, 2 or 5 × a power of ten at or above `maxMs` (at least 1 s), ticks per decade. */
export function logAxis(maxMs: number): LogAxis {
  let decade = 1000, topMs = 1000;
  while (topMs < maxMs) {
    const next = [2, 5, 10].map(m => m * decade).find(t => t >= maxMs);
    if (next !== undefined) topMs = next; else decade *= 10;
    if (topMs >= maxMs) break;
  }
  const ticks: number[] = [];
  for (let t = AXIS_MIN_MS; t <= topMs; t *= 10) ticks.push(t);
  const span = Math.log10(topMs / AXIS_MIN_MS);
  const x = (ms: number) => (ms <= AXIS_MIN_MS ? 0 : Math.min(100, (Math.log10(ms / AXIS_MIN_MS) / span) * 100));
  return { topMs, ticks, x };
}

/** Gridlines between AXIS_MIN_MS and `topMs` at 1, 2 and 5 of each decade (decades are the major ones). */
export function logGrid(topMs: number): { ms: number; major: boolean }[] {
  const out: { ms: number; major: boolean }[] = [];
  for (let d = AXIS_MIN_MS; d <= topMs; d *= 10) {
    for (const m of [1, 2, 5]) if (d * m <= topMs) out.push({ ms: d * m, major: m === 1 });
  }
  return out;
}

/** Ticks for a linear axis from 0 to at least `maxMs`: steps of 1, 2 or 5 × a power of ten, at most `count` of them. */
export function linearTicks(maxMs: number, count = 5): { topMs: number; ticks: number[] } {
  const max = Math.max(maxMs, 1);
  const raw = max / count;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map(m => m * p).find(x => x >= raw) as number;
  const topMs = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let t = 0; t <= topMs + step / 2; t += step) ticks.push(Math.round(t));
  return { topMs, ticks };
}

/** "10 ms", "100 ms", "1 s", "10 s", "100 s": a tick label. */
export function tickLabel(ms: number): string {
  return ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${ms / 1000} s` : `${+(ms / 60_000).toFixed(1)} min`;
}

/** A short time: "0 ms", "38 ms", "0.42 s", "3.2 s", "41 s", "8 min 41 s". */
export function shortSpan(ms: number): string {
  const a = Math.abs(ms), sign = ms < 0 ? "−" : "";
  if (a < 1000) return `${sign}${Math.round(a)} ms`;
  if (a < 10_000) return `${sign}${(a / 1000).toFixed(2)} s`;
  if (a < 90_000) return `${sign}${(a / 1000).toFixed(a < 20_000 ? 1 : 0)} s`;
  const s = Math.round(a / 1000);
  return `${sign}${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ""}`;
}

// --- empty templates first -------------------------------------------------------------------------------------------

export interface EmptyFirst {
  /** Reliable feeds whose first template was empty, longest wait first. */
  rows: { feed: string; emptyMs: number; usualEmptyMs: number | null }[];
  /** Feeds (any) that sent only empty templates at this height. */
  onlyEmpty: string[];
  /** Reliable feeds: what the rows are out of. */
  of: number;
  maxMs: number;
}

export function emptyFirst(feeds: readonly DigestFeed[]): EmptyFirst {
  const rows = feeds
    .filter(f => f.reliable && f.empty_ms !== null && f.empty_ms > 0)
    .map(f => ({ feed: f.feed, emptyMs: f.empty_ms as number, usualEmptyMs: f.base.empty_ms }))
    .sort((a, b) => b.emptyMs - a.emptyMs || a.feed.localeCompare(b.feed));
  const onlyEmpty = feeds.filter(f => f.empty_ms === null && f.templates > 0).map(f => f.feed).sort((a, b) => a.localeCompare(b));
  return { rows, onlyEmpty, of: feeds.filter(f => f.reliable).length, maxMs: Math.max(0, ...rows.map(r => r.emptyMs)) };
}

// --- coverage --------------------------------------------------------------------------------------------------------

export interface Coverage {
  feeds: number;
  reliable: number;
  absent: { feed: string; prev: number }[];
}

export function coverage(d: Pick<HeightDigest, "feeds" | "absent_feeds">): Coverage {
  return { feeds: d.feeds.length, reliable: d.feeds.filter(f => f.reliable).length, absent: [...d.absent_feeds] };
}

// --- the template list -----------------------------------------------------------------------------------------------

export type ListMode = "first" | "last" | "all";
export type ListSort = "asc" | "desc";

/** A row's receive time as received, not latency adjusted (ms; 0 when unreadable). */
const rawMs = (r: SortedRow) => templateTimeMs(r.raw_timestamp ?? r.timestamp) ?? 0;

/**
 * The rows the list shows. `first`: each pool's earliest template; `last`: each pool's latest received before the block
 * reached our node (`blockSeenMs`; every template when that is unknown); `all`: every template. Pools in `hidden` are
 * left out. Ordered by the shown (possibly latency adjusted) time, oldest or newest first.
 */
export function templateList(rows: readonly SortedRow[], { mode, hidden, sort, blockSeenMs }: {
  mode: ListMode; hidden: ReadonlySet<string>; sort: ListSort; blockSeenMs: number | null;
}): SortedRow[] {
  const shown = rows.filter(r => !hidden.has(r.pool_name));
  let out: SortedRow[];
  if (mode === "all") out = [...shown];
  else {
    const pick = new Map<string, SortedRow>();
    for (const r of shown) {
      if (mode === "last" && blockSeenMs !== null && rawMs(r) > blockSeenMs) continue;
      const cur = pick.get(r.pool_name);
      const t = receivedMs(r);
      if (!cur || (mode === "first" ? t < receivedMs(cur) : t >= receivedMs(cur))) pick.set(r.pool_name, r);
    }
    out = [...pick.values()];
  }
  const dir = sort === "asc" ? 1 : -1;
  return out.sort((a, b) => dir * (receivedMs(a) - receivedMs(b)) || a.pool_name.localeCompare(b.pool_name));
}

/** The columns whose cell can differ from the pool's previous template (nTime and the receive time always do). */
export const CHANGE_KEYS = ["parent", "script", "output", "clean", "set", "first", "version", "nbits", "mergeMining"] as const satisfies readonly ColumnKey[];
type ChangeKey = (typeof CHANGE_KEYS)[number];

const cell: Record<ChangeKey, (r: SortedRow) => unknown> = {
  parent: r => r.prev_hash,
  script: r => r.coinbaseScriptASCII,
  output: r => r.coinbaseOutputValue,
  clean: r => String(r.clean_jobs),
  set: r => setKey(r.merkle_branches),
  first: r => r.first_transaction,
  version: r => r.version,
  nbits: r => r.nbits ?? "",
  mergeMining: r => r.mergeMining ?? "",
};

/**
 * Per row, the cells that differ from the previous template of the same pool on the same connection, in receive order
 * (a pool's first template here has none: there is nothing before it at this height to compare with).
 */
export function changedCells(rows: readonly SortedRow[]): Map<SortedRow, ReadonlySet<ColumnKey>> {
  const out = new Map<SortedRow, ReadonlySet<ColumnKey>>();
  const prev = new Map<string, SortedRow>();
  const byTime = [...rows].sort((a, b) => rawMs(a) - rawMs(b));
  for (const r of byTime) {
    const k = `${r.pool_name}\0${r.source_id ?? ""}`;
    const p = prev.get(k);
    const changed = new Set<ColumnKey>();
    if (p) for (const key of CHANGE_KEYS) if (cell[key](p) !== cell[key](r)) changed.add(key);
    out.set(r, changed);
    prev.set(k, r);
  }
  return out;
}

/** The earliest shown time among rows (ms), the list's "Received" zero; null for none. */
export function firstReceivedMs(rows: readonly SortedRow[]): number | null {
  let first: number | null = null;
  for (const r of rows) { const t = receivedMs(r); if (t && (first === null || t < first)) first = t; }
  return first;
}
