/**
 * The redesign's live templates table on Home (#446): pure helpers, unit-tested in lib/__tests__/liveTable.test.ts.
 *
 *   transaction bound   a template carries no transaction count, only its merkle branches: b branches mean
 *                       2^(b-1)+1 to 2^b transactions, coinbase included (b = 0: the coinbase alone, an empty
 *                       template). Shown as "≤ 2^b" (docs/methodology.md, "Transactions in a template").
 *   transaction set     the exact merkle branches (docs/glossary.md): equal branches, the same transactions in the same
 *                       order.
 *   set colour          only a set two or more feeds carry at the current height gets a colour, one of SET_COLOURS
 *                       well-separated slots (--sw-set-1…6, both themes), kept while the set stays shared; a set only
 *                       one feed carries, or one past the slots, gets a neutral mark. So two colours on screen are
 *                       always two sets, and equal colours always one. Colours mean nothing across heights or visits.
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

/**
 * Per set at the current height: the feeds whose latest template carries it. Another connection's rows are left out
 * unless `connections` (a pool's other connection can carry a set another pool's feed has); a pool counts once.
 */
export function feedsBySet(rows: readonly SortedRow[], height: number | null, connections = false): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of rows) {
    if ((r.connection && !connections) || r.height !== height) continue;
    const k = setKey(r.merkle_branches);
    if (!k) continue;
    const list = out.get(k);
    if (list) { if (!list.includes(r.pool_name)) list.push(r.pool_name); } else out.set(k, [r.pool_name]);
  }
  return out;
}

/** How many sets can have a colour at once: the palette's slots (--sw-set-1…6 in globals.css). */
export const SET_COLOURS = 6;
/** The colour of a set's slot (a theme variable), or null: no slot. */
export const slotColour = (slot: number | undefined): string | null => (slot === undefined ? null : `var(--sw-set-${slot + 1})`);

/** Which slot each shared set holds, and when each slot was last given up (so the longest-free one is reused first). */
export interface SetSlots {
  slots: ReadonlyMap<string, number>;
  freedAt: readonly number[];
  tick: number;
}

/** The set cell's hover, before the transaction bound: who carries the set, and why it has its colour or none. */
export function setNote(setFeeds: readonly string[] | undefined, coloured: boolean, previousHeight = false, scope: "now" | "list" = "now"): string {
  if (previousHeight) return "A set for the previous height, not compared.";
  const when = scope === "now" ? "right now" : "in the templates listed";
  if (!setFeeds || setFeeds.length < 2) return `Only this feed has this set ${scope === "now" ? "now" : "in the templates listed"}, so it has no colour.`;
  return `Received by ${setFeeds.join(", ")}. ${coloured
    ? `Each colour is one exact set, shared by two or more feeds ${when}.`
    : `More than ${SET_COLOURS} sets are shared ${when}, so this one has no colour.`}`;
}

/**
 * The colour slots after an update. `sets` is feedsBySet's result: a set two or more feeds carry keeps its slot, or
 * takes the slot free the longest (most feeds first, then by key); a set no longer shared gives its slot up. Sets past
 * the `size` slots get none. Pure: the previous state is not changed.
 */
export function assignSetSlots(prev: SetSlots | null, sets: ReadonlyMap<string, readonly string[]>, size = SET_COLOURS): SetSlots {
  const tick = (prev?.tick ?? 0) + 1;
  const freedAt = prev ? [...prev.freedAt] : Array.from({ length: size }, () => 0);
  const slots = new Map<string, number>();
  const used = new Set<number>();
  for (const [k, slot] of prev?.slots ?? []) {
    if ((sets.get(k)?.length ?? 0) > 1 && slot < size) { slots.set(k, slot); used.add(slot); } else freedAt[slot] = tick;
  }
  const fresh = [...sets].filter(([k, feeds]) => feeds.length > 1 && !slots.has(k))
    .sort(([ka, a], [kb, b]) => b.length - a.length || (ka < kb ? -1 : ka > kb ? 1 : 0));
  for (const [k] of fresh) {
    let best = -1;
    for (let i = 0; i < size; i++) if (!used.has(i) && (best < 0 || freedAt[i] < freedAt[best])) best = i;
    if (best < 0) break;
    slots.set(k, best);
    used.add(best);
  }
  // unchanged: keep the old object, so nothing downstream re-renders for it
  if (prev && slots.size === prev.slots.size && [...slots].every(([k, v]) => prev.slots.get(k) === v)) return prev;
  return { slots, freedAt, tick };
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
