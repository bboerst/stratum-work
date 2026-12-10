/**
 * The redesign's live templates table on Home (#446): pure helpers, unit-tested in lib/__tests__/liveTable.test.ts.
 *
 *   transaction bound   a template carries no transaction count, only its merkle branches: b branches mean
 *                       2^(b-1)+1 to 2^b transactions, coinbase included (b = 0: the coinbase alone, an empty
 *                       template). Shown as "≤ 2^b" (docs/methodology.md, "Transactions in a template").
 *   transaction set     the exact merkle branches (docs/glossary.md): equal branches, the same transactions in the same
 *                       order. A set's colour is hashed from its branches, so it is the same on every page and over
 *                       time, and needs no label.
 *   sorts               share of blocks, set, received, pool; another connection's row (#321) stays under its pool's.
 */
import type { SortedRow } from "@/types/tableTypes";
import { templateTimeMs } from "@/lib/txFeeRates";

/** The most transactions a template with `branches` merkle branches can hold (coinbase included); 1 for none. */
export function txUpperBound(branches: number): number {
  return branches <= 0 ? 1 : 2 ** branches;
}

/** The range of transaction counts `branches` merkle branches allow, coinbase included: [min, max]. */
export function txRange(branches: number): [number, number] {
  return branches <= 0 ? [1, 1] : [2 ** (branches - 1) + 1, 2 ** branches];
}

/** A transaction set's key: its exact merkle branches; "" for an empty template (no set). */
export function setKey(branches: readonly string[] | undefined | null): string {
  return branches && branches.length ? branches.join(",") : "";
}

// djb2 over the whole string: every branch moves the colour (a sum of char codes, as getMerkleColor uses, would give
// two sets of the same characters the same colour)
function hash(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return h >>> 0;
}

const colours = new Map<string, string>();
/** A set's colour, hashed from its branches; null for an empty template. */
export function setColour(key: string): string | null {
  if (!key) return null;
  let c = colours.get(key);
  if (!c) {
    const h = hash(key);
    c = `hsl(${h % 360}, 62%, ${52 + ((h >>> 9) % 16)}%)`;
    if (colours.size > 2000) colours.clear();
    colours.set(key, c);
  }
  return c;
}

/** Per set at the current height: the feeds whose latest template carries it (another connection's rows left out). */
export function feedsBySet(rows: readonly SortedRow[], height: number | null): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of rows) {
    if (r.connection || r.height !== height) continue;
    const k = setKey(r.merkle_branches);
    if (!k) continue;
    const list = out.get(k);
    if (list) { if (!list.includes(r.pool_name)) list.push(r.pool_name); } else out.set(k, [r.pool_name]);
  }
  return out;
}

export type LiveSort = "share" | "set" | "received" | "pool";
export const LIVE_SORTS: { value: LiveSort; label: string }[] = [
  { value: "share", label: "Share of blocks" },
  { value: "set", label: "Set" },
  { value: "received", label: "Received" },
  { value: "pool", label: "Pool" },
];

const byName = (a: SortedRow, b: SortedRow) => a.pool_name.localeCompare(b.pool_name, undefined, { sensitivity: "base" });
/** A row's receive time in ms (latency-adjusted when the viewer chose that); 0 when unreadable. */
export const receivedMs = (r: Pick<SortedRow, "timestamp">) => templateTimeMs(r.timestamp) ?? 0;

/**
 * The rows in display order. `share` gives a feed's share (null: none, sorted last). The current height's rows come
 * before older ones under every sort but Pool. Set: the set most feeds carry first, then the share; empty templates
 * after full ones. Received: newest first. Another connection's row follows its pool's row, in letter order.
 */
export function sortLiveRows(
  rows: readonly SortedRow[],
  sort: LiveSort,
  share: (feed: string) => number | null,
  height: number | null,
  compareLetters: (a: string, b: string) => number = (a, b) => (a < b ? -1 : a > b ? 1 : 0),
): SortedRow[] {
  const main = rows.filter(r => !r.connection);
  const sets = sort === "set" ? feedsBySet(rows, height) : null;
  const stale = (r: SortedRow) => (r.height === height ? 0 : 1);
  const byShare = (a: SortedRow, b: SortedRow) => (share(b.pool_name) ?? -1) - (share(a.pool_name) ?? -1);
  main.sort((a, b) => {
    if (sort === "pool") return byName(a, b);
    const s = stale(a) - stale(b);
    if (s) return s;
    if (sort === "received") return receivedMs(b) - receivedMs(a) || byName(a, b);
    if (sort === "set" && sets) {
      const ka = setKey(a.merkle_branches), kb = setKey(b.merkle_branches);
      const e = (ka ? 0 : 1) - (kb ? 0 : 1);
      if (e) return e;
      const n = (sets.get(kb)?.length ?? 0) - (sets.get(ka)?.length ?? 0);
      if (n) return n;
      if (ka !== kb) return ka < kb ? -1 : 1;
    }
    return byShare(a, b) || byName(a, b);
  });
  const subs = new Map<string, SortedRow[]>();
  for (const r of rows) {
    if (!r.connection) continue;
    const list = subs.get(r.pool_name);
    if (list) list.push(r); else subs.set(r.pool_name, [r]);
  }
  if (subs.size === 0) return main;
  const out: SortedRow[] = [];
  for (const r of main) {
    out.push(r);
    const list = subs.get(r.pool_name)?.filter(s => s.height >= r.height);
    if (list?.length) out.push(...list.sort((a, b) => compareLetters(a.connection!, b.connection!)));
  }
  return out;
}

/** "+1.24 s" after the height's first template, "−3.1 s" before it (a row still on the previous height). */
export function sinceFirst(ms: number, firstMs: number | null): string | null {
  if (!ms || firstMs === null) return null;
  const s = (ms - firstMs) / 1000;
  const a = Math.abs(s);
  const v = a < 10 ? a.toFixed(2) : a < 100 ? a.toFixed(1) : Math.round(a).toLocaleString("en-US");
  return `${s < 0 ? "−" : "+"}${v} s`;
}
