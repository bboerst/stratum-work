// The live table's columns (#446): which exist, their headings, and which show by default. The pool column always
// shows; the viewer's choice is kept in browser storage (a per-viewer convenience: the defaults render without it).

export type ColumnKey =
  | "share" | "height" | "parent" | "script" | "output" | "clean" | "set" | "first"
  | "version" | "nbits" | "ntime" | "mergeMining" | "mergeMiningChange" | "raw" | "received";

export const COLUMNS: { key: ColumnKey; label: string; title?: string; on: boolean; right?: boolean }[] = [
  { key: "share", label: "Share · 2,016 blocks", on: true,
    title: "The share of the last 2,016 blocks mined by the pool this feed's templates pay (named when it isn't the feed's own name)" },
  { key: "height", label: "Height", on: true },
  { key: "parent", label: "Parent", on: true, title: "The block this template builds on" },
  { key: "script", label: "Coinbase script", on: true, title: "The coinbase's text, as the pool wrote it" },
  { key: "output", label: "Output BTC", on: true, title: "What the coinbase pays out in total, in BTC" },
  { key: "clean", label: "Clean", on: true, title: "Clean jobs: miners drop earlier work" },
  { key: "set", label: "Transaction set", on: true,
    title: "Colour: the exact transaction set (same colour, same transactions). The count is an upper bound from the merkle branches" },
  { key: "first", label: "First tx · fee rate", on: true, title: "The template's first transaction after the coinbase, and its fee rate" },
  { key: "version", label: "Version", on: false },
  { key: "nbits", label: "nBits", on: false },
  { key: "ntime", label: "nTime", on: false },
  { key: "mergeMining", label: "Merge mining", on: false, title: "Other chains this template commits to: AuxPoW (with its tree size) and OP_RETURN protocols" },
  { key: "mergeMiningChange", label: "MM change", on: false, title: "What changed vs this pool's previous template: +added, −removed, or chains whose commitment changed" },
  { key: "raw", label: "Coinbase raw", on: false, title: "The extranonce1 bytes are masked per connection (same length, not the real value)" },
  { key: "received", label: "Received", on: true, right: true,
    title: "When we received it, relative to the first template we received for its height (latency adjusted when that is on)" },
];

export const DEFAULT_COLUMNS = Object.fromEntries(COLUMNS.map(c => [c.key, c.on])) as Record<ColumnKey, boolean>;
export const COLUMNS_STORAGE_KEY = "sw-live-columns";

/** Stored choices over the defaults; anything unreadable is ignored. */
export function readColumns(raw: string | null): Record<ColumnKey, boolean> {
  const out = { ...DEFAULT_COLUMNS };
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const c of COLUMNS) if (typeof parsed[c.key] === "boolean") out[c.key] = parsed[c.key] as boolean;
  } catch { /* ignore */ }
  return out;
}
